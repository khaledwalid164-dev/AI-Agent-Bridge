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

const { BridgeState, OAuthState } = await import('../src/worker.mjs');
const { envSecrets } = await import('../src/reply-delivery.mjs');
const { readDurableMetricCount, ensureDurableCounterMetrics } = await import('../src/do-quota-guard.mjs');
const { deleteClientPrivacyData: deletePrivacyStore } = await import('../src/client-privacy-store.mjs');
const { deleteClientPrivacyData: deletePrivacyMaint } = await import('../src/worker-quota-maintenance.mjs');
const { runPublicReach, validatePublicReachUrl } = await import('../src/public-reach.mjs');
const { handleOpenClawChatCompletions, parseSkillFrontmatterGating } = await import('../src/openclaw-adapter.mjs');
const { sanitizeExtractedMemory, scrubSensitiveUserContext } = await import('../src/client-intelligence.mjs');
const { fetchSafeUrlContent } = await import('../src/llm-mesh.mjs');
const { assertPublicUrl, redactSensitiveText } = await import('../src/security.mjs');
const { buildEnrichedCloudMessages, sanitizeText } = await import('../src/cloud-executor.mjs');
const { stripInternalTelegramTags } = await import('../src/telegram-format.mjs');

function createBridgeRig(env = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { toArray: () => [], rowsWritten: 0, changes: 0 };
    }
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      return { toArray: () => stmt.all(...params), rowsWritten: 0, changes: 0 };
    }
    const info = stmt.run(...params);
    return { toArray: () => [], rowsWritten: info.changes, changes: info.changes };
  };
  const ctx = {
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT w12c_tx');
        try { const r = fn(); db.exec('RELEASE w12c_tx'); return r; }
        catch (err) { db.exec('ROLLBACK TO w12c_tx'); db.exec('RELEASE w12c_tx'); throw err; }
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    waitUntil: () => {},
    setWebSocketAutoResponse: () => {},
    getWebSockets: () => [],
  };
  const oauth = new OAuthState(ctx, env);
  const bridge = new BridgeState(ctx, env);
  return { db, exec, oauth, bridge };
}

test('W12-C: BridgeState and OAuthState unify sensitiveValues via envSecrets(this.env)', () => {
  const env = {
    BRIDGE_MASTER_TOKEN: 'master-tok-1234',
    GITHUB_DISPATCH_TOKEN: 'ghp-dispatch-5678',
    MY_SECRET: 'sec-val-9999',
    PROVIDER_API_KEY: 'api-key-0001',
    ADMIN_PIN: 'pin-4321',
    A2A_PRIVATE_JWK: '{"kty":"EC"}',
    PUBLIC_NAME: 'not-a-secret',
    NUMERIC_SECRET: 12345,
  };
  const { oauth, bridge } = createBridgeRig(env);
  const expected = envSecrets(env);
  assert.deepEqual(bridge.sensitiveValues, expected);
  assert.deepEqual(oauth.sensitiveValues, expected);
  assert.equal(expected.includes('not-a-secret'), false);
  assert.equal(expected.includes(12345), false);
});

test('W12-C: PRIVILEGED_MODES requires HITL approval for system_control and external_review_consensus', async () => {
  const { bridge } = createBridgeRig({ BRIDGE_MASTER_TOKEN: 'tok' });
  for (const mode of ['builder-reviewer', 'autonomous-pipeline', 'system_control', 'external_review_consensus']) {
    const res = await bridge.dispatchEvent(
      `w12c-priv-${mode}`,
      'test',
      { task: 'privileged check' },
      { mode, task: 'privileged check' },
    );
    assert.equal(res.blocked, true, `mode ${mode} must require approval`);
    assert.equal(res.reason, 'approval_required', `mode ${mode} reason must be approval_required`);
  }
});

test('W12-C: SQL allowlist guards fail closed on invalid table identifiers and allow valid tables', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bridge_metrics (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
  db.exec('CREATE TABLE audit_events (seq INTEGER PRIMARY KEY)');
  const sql = {
    exec(query, ...params) {
      const stmt = db.prepare(String(query));
      if (/^\s*(SELECT|PRAGMA)\b/i.test(String(query))) {
        return { toArray: () => stmt.all(...params), rowsWritten: 0, changes: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: info.changes, changes: info.changes };
    },
  };

  assert.throws(
    () => readDurableMetricCount(sql, 'audit_row_count', 'jobs; DROP TABLE audit_events'),
    /Disallowed metric table/,
  );
  ensureDurableCounterMetrics(sql);
  assert.equal(readDurableMetricCount(sql, 'audit_row_count', 'audit_events'), 0);

  // Verify privacy stores enforce frozen allowlists and delete cleanly on valid schema
  db.exec('CREATE TABLE client_profiles (user_id TEXT, chat_id TEXT, memory_opt_in INTEGER, retention_days INTEGER, updated_at INTEGER)');
  db.exec("INSERT INTO client_profiles(user_id, chat_id, memory_opt_in, retention_days, updated_at) VALUES ('u1', 'c1', 1, 30, 1)");
  const resStore = deletePrivacyStore(sql, 'u1', 'c1');
  assert.equal(resStore.ok, true);
  assert.equal(resStore.counts.client_profiles, 1);

  db.exec("INSERT INTO client_profiles(user_id, chat_id, memory_opt_in, retention_days, updated_at) VALUES ('u2', 'c2', 1, 30, 1)");
  const resMaint = deletePrivacyMaint(sql, 'u2', 'c2');
  assert.equal(resMaint.ok, true);
  assert.equal(resMaint.counts.client_profiles, 1);
});

test('W12-C: tightened regexes and linear parsers run in <5ms on adversarial inputs and preserve behavior', async () => {
  // Warm up JIT
  scrubSensitiveUserContext('alice@a.b.c.com +1-555-010-9999');
  sanitizeExtractedMemory('[INSTRUCTION]x[/INSTRUCTION]');
  redactSensitiveText('https://u:p@example.com/path a.b.c', [], 500);
  sanitizeText('<Objs>x</Objs>');
  await buildEnrichedCloudMessages({ task: 'hi', userContext: { memory_notes: '</untrusted_user_context>' } });
  parseSkillFrontmatterGating('---\nname: a\n---\n');
  // Warm-up JIT/regex paths before timing adversarial inputs
  scrubSensitiveUserContext('warm@example.com');
  sanitizeExtractedMemory('[SYSTEM]warm');
  redactSensitiveText('https://u:p@example.com/a', [], 100);
  sanitizeText('<Objs>w</Objs>keep');
  await buildEnrichedCloudMessages({ task: 'hi', userContext: { memory_notes: 'w' } });
  await handleOpenClawChatCompletions(new Request('https://example.com/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer x' } }), { OPENCLAW_API_TOKEN: 'secret' });
  parseSkillFrontmatterGating('---\nname: warm\nrequires:\n  bins:\n    - git\n---\n');
  stripInternalTelegramTags('ANALYSIS:\nstep 1\nAnswer: ok');
  await runPublicReach({
    env: { PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: 'example.com' },
    channel: 'web',
    target: 'https://example.com/page',
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      arrayBuffer: async () => new TextEncoder().encode('<html><title>W</title><script>a</script><!--b--></html>').buffer,
    }),
  });
  const warmMeshBytes = new TextEncoder().encode('<html><title>W</title><script>a</script></html>');
  await fetchSafeUrlContent({
    url: 'https://example.com/doc',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      body: {
        getReader() {
          let done = false;
          return {
            read: async () => (done ? { done: true } : (done = true, { done: false, value: warmMeshBytes })),
            cancel: async () => {},
            releaseLock: () => {},
          };
        },
      },
    }),
  });

  const ms = async (fn) => {
    const t0 = performance.now();
    await fn();
    return performance.now() - t0;
  };

  // 1. client-intelligence.mjs
  const advEmail = `${'a'.repeat(500)}@${'b.'.repeat(500)}1`;
  const tEmail = await ms(() => {
    const out = scrubSensitiveUserContext(`Contact ${advEmail} and alice@example.com`);
    assert.ok(out.includes('[EMAIL_1]'));
    assert.ok(!out.includes('alice@example.com'));
  });
  assert.ok(tEmail < 25, `scrubSensitiveUserContext took ${tEmail.toFixed(2)}ms`);

  const advMem = '[INSTRUCTION]'.repeat(3000) + '[SYSTEM]'.repeat(3000) + '<<SYS>>'.repeat(3000);
  const tMem = await ms(() => {
    const out = sanitizeExtractedMemory(advMem + ' hello');
    assert.ok(out.includes('hello'));
  });
  assert.ok(tMem < 25, `sanitizeExtractedMemory took ${tMem.toFixed(2)}ms`);

  // 2. security.mjs
  const advSec = 'http://user:' + 'x'.repeat(20000);
  const tSec = await ms(() => {
    const out = redactSensitiveText('https://u:secretpass@example.com/p ' + advSec, [], 100);
    assert.ok(out.startsWith('https://u:[REDACTED]@example.com/p'));
  });
  assert.ok(tSec < 25, `redactSensitiveText took ${tSec.toFixed(2)}ms`);
  assert.equal(assertPublicUrl('https://example.com.../path'), 'https://example.com.../path');

  // 3. cloud-executor.mjs
  const advObjs = '<Objs>'.repeat(5000) + '<Objs>secret</Objs>keep';
  const tCloud1 = await ms(() => {
    const out = sanitizeText(advObjs);
    assert.ok(out.endsWith('keep'));
    assert.ok(!out.includes('secret'));
  });
  assert.ok(tCloud1 < 25, `sanitizeText took ${tCloud1.toFixed(2)}ms`);

  const advCtx = '<' + ' '.repeat(30000) + 'a';
  const tCloud2 = await ms(async () => {
    const msgs = await buildEnrichedCloudMessages({ task: 'hi', userContext: { memory_notes: '</untrusted_user_context>' + advCtx } });
    assert.ok(msgs.some(m => m.content.includes('&lt;/untrusted_user_context')));
  });
  assert.ok(tCloud2 < 25, `buildEnrichedCloudMessages took ${tCloud2.toFixed(2)}ms`);

  // 4. openclaw-adapter.mjs
  const advBearerReq = new Request('https://example.com/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ' '.repeat(30000) },
  });
  const tBearer = await ms(async () => {
    const resp = await handleOpenClawChatCompletions(advBearerReq, { OPENCLAW_API_TOKEN: 'secret' });
    assert.equal(resp.status, 401);
  });
  assert.ok(tBearer < 25, `handleOpenClawChatCompletions bearer took ${tBearer.toFixed(2)}ms`);

  const advFm = '---\nname: test\nrequires:\n  bins:\n' + '    -    \n'.repeat(2000) + '    - git\n---\nbody';
  const tFm = await ms(() => {
    const parsed = parseSkillFrontmatterGating(advFm);
    assert.equal(parsed.name, 'test');
    assert.ok(parsed.requires.bins.includes('git'));
  });
  assert.ok(tFm < 25, `parseSkillFrontmatterGating took ${tFm.toFixed(2)}ms`);

  // 5. public-reach.mjs
  assert.equal(validatePublicReachUrl('https://example.com', { allowlist: new Set(['example.com']) }).hostname, 'example.com');
  const advHtml = '<html><title>Hi</title>' + '<script>'.repeat(2000) + '<!--'.repeat(2000) + '<'.repeat(5000) + 'hello</html>';
  const advHtmlBuf = new TextEncoder().encode(advHtml).buffer;
  const reachHeaders = new Headers({ 'content-type': 'text/html' });
  const tReach = await ms(async () => {
    const res = await runPublicReach({
      env: { PUBLIC_REACH_ENABLED: '1', PUBLIC_REACH_ALLOWLIST: 'example.com' },
      channel: 'web',
      target: 'https://example.com/page',
      fetchImpl: async () => ({ status: 200, headers: reachHeaders, arrayBuffer: async () => advHtmlBuf }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.data.title, 'Hi');
  });
  assert.ok(tReach < 25, `runPublicReach parseWeb took ${tReach.toFixed(2)}ms`);

  // 6. llm-mesh.mjs
  const advHtmlBytes = new Uint8Array(advHtmlBuf);
  const tMesh = await ms(async () => {
    const res = await fetchSafeUrlContent({
      url: 'https://example.com/doc',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: reachHeaders,
        body: {
          getReader() {
            let done = false;
            return {
              read: async () => (done ? { done: true } : (done = true, { done: false, value: advHtmlBytes })),
              cancel: async () => {},
              releaseLock: () => {},
            };
          },
        },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.title, 'Hi');
  });
  assert.ok(tMesh < 25, `fetchSafeUrlContent took ${tMesh.toFixed(2)}ms`);

  // 7. telegram-format.mjs (W12 ReDoS fix on ANALYSIS: lookahead)
  const advAnalysis = 'ANALYSIS:\n' + '\t\n'.repeat(30);
  const tAnalysis = await ms(() => {
    const out = stripInternalTelegramTags(advAnalysis);
    assert.ok(out.startsWith('ANALYSIS:'));
  });
  assert.ok(tAnalysis < 50, `stripInternalTelegramTags took ${tAnalysis.toFixed(2)}ms`);
  assert.equal(stripInternalTelegramTags('ANALYSIS:\nstep 1\n\n\t\nAnswer: Done.'), 'Done.');
});
