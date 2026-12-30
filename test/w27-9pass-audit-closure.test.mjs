import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(fs.readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const [
  { isSafePattern },
  { KNOWN_TELEGRAM_COMMANDS, resolveTelegramCommandPlane },
  { fetchHackerNews, formatPublicApiResult },
  { handleTelegramCloudFileGen },
  { buildOrganizedHtmlDocument },
  { handleIngress },
  { createPluginRegistry },
  { verifyA2aEndpoints },
  { exportClientPrivacyData: exportWorkerQuotaPrivacyData },
  { exportClientPrivacyData: exportStorePrivacyData },
  { MIGRATION_ORDER },
] = await Promise.all([
  import('../src/expected-output.mjs'),
  import('../src/telegram-command-plane.mjs'),
  import('../src/public-apis-toolkit.mjs'),
  import('../src/telegram-file-gen.mjs'),
  import('../src/telegram-report-builder.mjs'),
  import('../src/ingress.mjs'),
  import('../sdk/plugin-sdk.mjs'),
  import('../scripts/verify-a2a.mjs'),
  import('../src/worker-quota-maintenance.mjs'),
  import('../src/client-privacy-store.mjs'),
  import('../src/worker.mjs'),
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function makeMockSql(tables = {}) {
  return {
    exec(query, ...params) {
      const q = String(query);
      for (const [name, rows] of Object.entries(tables)) {
        if (q.includes(`FROM ${name}`)) {
          const filtered = typeof rows === 'function' ? rows(q, params) : rows;
          return {
            toArray() {
              return Array.isArray(filtered) ? filtered : [];
            },
          };
        }
      }
      return {
        toArray() {
          return [];
        },
      };
    },
  };
}

test('P8-P0-01: isSafePattern rejects ReDoS patterns in <15ms and accepts safe patterns', () => {
  isSafePattern('^warmup+$');
  const unsafe = [
    '(a+)(a+)$',
    '([a-z]+)?[a-z]+$',
    '(?:[a-z]+)(?:[a-z]+)b$',
    '(a+)+$',
  ];
  for (const pat of unsafe) {
    const start = performance.now();
    const verdict = isSafePattern(pat);
    const elapsedMs = performance.now() - start;
    assert.equal(verdict, false, `expected unsafe pattern to be rejected: ${pat}`);
    assert.ok(elapsedMs < 15, `isSafePattern(${pat}) took ${elapsedMs.toFixed(2)}ms (expected <15ms)`);
  }

  for (const safe of ['^[a-z0-9_-]+$', '^\\d{4}-\\d{2}-\\d{2}$', '^ok$']) {
    assert.equal(isSafePattern(safe), true, `expected safe pattern to pass: ${safe}`);
  }
});

test('P8-API-01/02/03: /chem, /arxiv, /hn, /wiki resolve cleanly and format fallback fields', () => {
  for (const cmd of ['chem', 'arxiv', 'hn', 'wiki']) {
    assert.ok(
      Object.hasOwn(KNOWN_TELEGRAM_COMMANDS, cmd),
      `expected SYSTEM_COMMANDS / KNOWN_TELEGRAM_COMMANDS to register '${cmd}'`,
    );
  }

  const chem = resolveTelegramCommandPlane('/chem aspirin', { isOwner: false });
  assert.equal(chem?.handled, true);
  assert.equal(chem?.pendingAsync, true);
  assert.equal(chem?.command, 'chem');
  assert.ok(chem?.parsed?.query || chem?.parsed?.compound || chem?.parsed?.name);

  const arxiv = resolveTelegramCommandPlane('/arxiv transformers', { isOwner: false });
  assert.equal(arxiv?.handled, true);
  assert.equal(arxiv?.pendingAsync, true);
  assert.equal(arxiv?.command, 'arxiv');
  assert.equal(arxiv?.parsed?.query, 'transformers');

  const hn = resolveTelegramCommandPlane('/hn 3', { isOwner: false });
  assert.equal(hn?.handled, true);
  assert.equal(hn?.pendingAsync, true);
  assert.equal(hn?.command, 'hn');
  assert.equal(hn?.parsed?.limit, 3);

  const wiki = resolveTelegramCommandPlane('/wiki ar الكيمياء', { isOwner: false });
  assert.equal(wiki?.handled, true);
  assert.equal(wiki?.pendingAsync, true);
  assert.equal(wiki?.command, 'wiki');
  assert.equal(wiki?.parsed?.lang, 'ar');
  assert.ok(wiki?.parsed?.topic?.includes('الكيمياء') || wiki?.parsed?.query?.includes('الكيمياء'));

  const wikiFormatted = formatPublicApiResult({
    ok: true,
    kind: 'wiki',
    lang: 'ar',
    title: 'الكيمياء',
    extract: 'علم المادة والتفاعلات.',
    pageUrl: 'https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D9%83%D9%8A%D9%85%D9%8A%D8%A7%D8%A1',
    source: 'ar.wikipedia.org',
  }, { arabic: true });
  assert.ok(wikiFormatted.includes('علم المادة والتفاعلات.'));
  assert.ok(wikiFormatted.includes('https://ar.wikipedia.org/'));

  const chemFormatted = formatPublicApiResult({
    ok: true,
    kind: 'chem',
    query: 'aspirin',
    formula: 'C9H8O4',
    molecularWeight: '180.16',
    iupacName: '2-acetyloxybenzoic acid',
    cid: 2244,
    source: 'pubchem.ncbi.nlm.nih.gov',
  });
  assert.ok(chemFormatted.includes('aspirin'));
  assert.ok(chemFormatted.includes('2-acetyloxybenzoic acid'));
});

test('P8-API-04: fetchHackerNews caps peak in-flight requests <= 2 and caches repeat calls', async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  let totalCalls = 0;

  const mockFetch = async (url) => {
    totalCalls += 1;
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 15));
      if (String(url).endsWith('/topstories.json')) {
        return new Response(JSON.stringify([101, 102, 103, 104]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const match = String(url).match(/\/item\/(\d+)\.json$/);
      const id = Number(match?.[1] ?? 0);
      return new Response(JSON.stringify({
        id,
        title: `Story ${id}`,
        score: id,
        url: `https://example.com/${id}`,
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } finally {
      inFlight -= 1;
    }
  };

  const first = await fetchHackerNews(4, { fetchImpl: mockFetch });
  assert.equal(first.ok, true);
  assert.equal(first.items.length, 4);
  assert.ok(peakInFlight <= 2, `expected peak in-flight <= 2, got ${peakInFlight}`);

  const callsAfterFirst = totalCalls;
  const second = await fetchHackerNews(4, { fetchImpl: mockFetch });
  assert.equal(second.ok, true);
  assert.equal(second.items.length, 4);
  assert.equal(totalCalls, callsAfterFirst, 'repeat fetchHackerNews call should be served from cache');
});

test('P8-API-05 / MOD-01: ingress.mjs passes messageId/update and checks handled === true', () => {
  const ingressSrc = readRepoFile('src/ingress.mjs');
  assert.match(ingressSrc, /executeTelegramLifeCommand\s*\([\s\S]*?messageId/);
  assert.match(ingressSrc, /executeTelegramLifeCommand\s*\([\s\S]*?\bupdate\b/);
  assert.match(ingressSrc, /handled\s*===\s*true/);
});

test('ART-01/02: telegram-file-gen wraps raw HTML with CSP and downgrades .svg to .svg.txt', async () => {
  const uploads = [];
  const deps = {
    sendReply: async () => true,
    sendMultipart: async (_env, _method, _fields, _fieldName, bytes, filename, mimeType) => {
      uploads.push({
        text: new TextDecoder().decode(bytes),
        filename,
        mimeType,
      });
      return true;
    },
  };

  const htmlRes = await handleTelegramCloudFileGen({
    text: '/html page.html create a status page',
    chatId: '1',
    isOwner: true,
    env: {
      AI: {
        run: async () => ({
          response: '<!doctype html><html><body><script>alert(1)</script><p>hi</p></body></html>',
        }),
      },
    },
    deps,
  });
  assert.equal(htmlRes.handled, true);
  const htmlUpload = uploads.at(-1);
  assert.ok(htmlUpload, 'expected HTML upload');
  assert.match(htmlUpload.text, /Content-Security-Policy/);
  assert.match(htmlUpload.text, /base-uri 'none'; form-action 'none';/);
  assert.ok(!/<script>alert\(1\)<\/script>/i.test(htmlUpload.text), 'raw script tag must be escaped/neutralized');

  const svgRes = await handleTelegramCloudFileGen({
    text: '/file icon.svg draw a star icon',
    chatId: '1',
    isOwner: true,
    env: {
      AI: {
        run: async () => ({
          response: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        }),
      },
    },
    deps,
  });
  assert.equal(svgRes.handled, true);
  const svgUpload = uploads.at(-1);
  assert.ok(svgUpload, 'expected SVG upload');
  assert.ok(svgUpload.filename.endsWith('.svg.txt'), `expected .svg.txt, got ${svgUpload.filename}`);
  assert.ok(String(svgUpload.mimeType).startsWith('text/plain'), `expected text/plain, got ${svgUpload.mimeType}`);
});

test('P9-XSS-03: buildOrganizedHtmlDocument enforces base-uri none and form-action none', () => {
  const html = buildOrganizedHtmlDocument({ title: 'Audit', markdownBody: '# Hello' });
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /base-uri 'none'; form-action 'none';/);
});

test('P9-LIVE-04: well-known agent-card.json and jwks.json emit Access-Control-Allow-Origin: *', async () => {
  const env = {
    A2A_JWS_PUBLIC_JWK: JSON.stringify({
      kty: 'EC',
      crv: 'P-256',
      x: 'AA',
      y: 'BB',
      kid: 'test-kid',
      use: 'sig',
      alg: 'ES256',
    }),
  };

  for (const endpoint of ['/.well-known/agent-card.json', '/.well-known/jwks.json']) {
    const req = new Request(`https://bridge.example.com${endpoint}`, { method: 'GET' });
    const res = await handleIngress(req, env);
    assert.equal(res.status, 200, `${endpoint} should return HTTP 200`);
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      '*',
      `${endpoint} must emit Access-Control-Allow-Origin: *`,
    );
  }
});

test('P8-DIF-01: plugin-sdk strips sensitive context keys and combines init.signal with timeout signal', async () => {
  let seenKeys = [];
  let abortedByCaller = false;
  let capturedSignal = null;

  const callerController = new AbortController();
  const registry = createPluginRegistry({ maxTimeoutMs: 5000 });
  registry.register({
    id: 'w27-sandbox-test',
    version: '1.0.0',
    name: 'W27 Sandbox Test',
    permissions: ['net:public'],
    commands: [
      {
        name: 'probe-ctx',
        description: 'Inspect sandboxed context',
        handler: async (ctx) => {
          seenKeys = Object.keys(ctx);
          await ctx.capabilities.http.fetch('https://api.example.com/data', {
            signal: callerController.signal,
          });
          return { ok: true };
        },
      },
    ],
  });

  await registry.runCommand('probe-ctx', {
    headers: { authorization: 'Bearer test-placeholder' },
    apiKey: 'redacted-placeholder',
    db: { exec: () => {} },
    config: { secret: true },
    fetchImpl: async (_url, init) => {
      capturedSignal = init?.signal ?? null;
      callerController.abort(new Error('caller_cancelled'));
      abortedByCaller = Boolean(capturedSignal?.aborted);
      return new Response('{}', { status: 200 });
    },
    __callerSignal: callerController.signal,
  });

  for (const forbidden of ['headers', 'apiKey', 'db', 'config', 'fetchImpl', '__callerSignal']) {
    assert.equal(seenKeys.includes(forbidden), false, `sandboxed context must strip '${forbidden}'`);
  }
  assert.ok(capturedSignal, 'expected combined signal to be forwarded to fetch');
  assert.equal(abortedByCaller, true, 'aborting init.signal must abort combined fetch signal');
});

test('P9-SCR-01/02/03: script hardening checks', () => {
  const attestation = readRepoFile('scripts/verify-live-deploy-attestation.mjs');
  assert.ok(
    !attestation.includes("shell: process.platform === 'win32'"),
    'verify-live-deploy-attestation.mjs must not use shell: process.platform === win32',
  );

  for (const scriptPath of ['scripts/self-heal.mjs', 'scripts/bridge-router-core.mjs']) {
    const src = readRepoFile(scriptPath);
    assert.match(src, /redirect:\s*'error'/, `${scriptPath} must enforce redirect: 'error'`);
    assert.match(src, /https:/i, `${scriptPath} must enforce HTTPS-or-loopback policy`);
    assert.match(src, /127\.0\.0\.1|localhost|loopback/i, `${scriptPath} must restrict HTTP to loopback`);
  }

  const crossSync = readRepoFile('scripts/cross-session-sync.mjs');
  assert.ok(crossSync.includes('Buffer.alloc('), 'cross-session-sync.mjs must use Buffer.alloc');
  assert.ok(crossSync.includes('bytesRead'), 'cross-session-sync.mjs must honor bytesRead');
});

test('P8-P0-03/04 + Codex W26 P2: verify-a2a fail-closed, chat context export, group reply_to_message strip', async () => {
  const mockFetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === '/.well-known/jwks.json') {
      return new Response('unavailable', { status: 503 });
    }
    if (p === '/.well-known/agent-card.json' || p === '/.well-known/agent.json') {
      return new Response(JSON.stringify({
        name: 'AI-Agent-Bridge',
        version: '1.0.0',
        supportedInterfaces: [{ url: 'https://bridge.example.com/a2a' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/.well-known/oauth-authorization-server') {
      return new Response(JSON.stringify({
        issuer: 'https://bridge.example.com',
        authorization_endpoint: 'https://bridge.example.com/auth',
        token_endpoint: 'https://bridge.example.com/token',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/.well-known/oauth-protected-resource') {
      return new Response(JSON.stringify({
        resource: 'https://bridge.example.com/mcp',
        authorization_servers: ['https://bridge.example.com'],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const a2aReport = await verifyA2aEndpoints('https://bridge.example.com', { fetchImpl: mockFetch });
  assert.equal(a2aReport.ok, false, 'verifyA2aEndpoints must fail closed when JWKS fails on unsigned card');

  const sqlWithMem = makeMockSql({
    client_profiles: [{ user_id: 'u1', chat_id: 'g1', memory_opt_in: 1, retention_days: 30 }],
    telegram_chat_context_memory: [{ chat_id: 'g1', summary_text: 'ctx-entry', updated_at: 1 }],
    telegram_inbox: [{
      update_id: 10,
      status: 'done',
      created_at: 1,
      updated_at: 1,
      payload_json: JSON.stringify({
        update_id: 10,
        message: {
          message_id: 50,
          from: { id: 'u1' },
          chat: { id: 'g1', type: 'supergroup' },
          text: 'my message',
          reply_to_message: {
            message_id: 49,
            from: { id: 'other-user' },
            text: 'foreign private context',
          },
        },
      }),
    }],
  });

  const { telegramChatContextStore } = await import('../src/telegram-context.mjs');
  const dmUserId = 'w27-dm-u1';
  const prevEntry = telegramChatContextStore._chats.get(dmUserId);
  telegramChatContextStore._chats.set(dmUserId, { text: [{ role: 'user', text: 'ctx-entry' }], media: [], task: [] });
  try {
    const dmQuotaExport = exportWorkerQuotaPrivacyData(makeMockSql({
      client_profiles: [{ user_id: dmUserId, chat_id: dmUserId, memory_opt_in: 1, retention_days: 30 }],
    }), dmUserId, dmUserId);
    assert.ok(
      dmQuotaExport.telegram_chat_context_memory,
      'worker-quota-maintenance exportClientPrivacyData must forward telegram_chat_context_memory',
    );
  } finally {
    if (prevEntry === undefined) telegramChatContextStore._chats.delete(dmUserId);
    else telegramChatContextStore._chats.set(dmUserId, prevEntry);
  }

  const storeExport = exportStorePrivacyData(sqlWithMem, 'u1', 'g1');
  const inboxEntry = storeExport.telegram_inbox?.[0];
  assert.ok(inboxEntry, 'expected user telegram_inbox row in export');
  const payload = JSON.parse(inboxEntry.payload_excerpt);
  assert.equal(
    payload?.message?.reply_to_message,
    undefined,
    'foreign reply_to_message must be stripped in group telegram_inbox export',
  );
});

test('migrations/0018-query-indexes.sql exists, drops dupes, adds 5 indexes, and is registered in MIGRATION_ORDER', () => {
  const migrationPath = path.join(REPO_ROOT, 'migrations', '0018-query-indexes.sql');
  assert.equal(fs.existsSync(migrationPath), true, '0018-query-indexes.sql must exist');

  const sql = fs.readFileSync(migrationPath, 'utf8');
  const drops = sql.match(/\bDROP\s+INDEX\b/gi) ?? [];
  const creates = sql.match(/\bCREATE\s+INDEX\b/gi) ?? [];
  assert.ok(drops.length >= 1, '0018-query-indexes.sql must drop duplicate index(es)');
  assert.equal(creates.length, 5, `expected 5 CREATE INDEX statements, got ${creates.length}`);
  assert.ok(
    MIGRATION_ORDER.includes('0018-query-indexes.sql'),
    'MIGRATION_ORDER must include 0018-query-indexes.sql',
  );
});
