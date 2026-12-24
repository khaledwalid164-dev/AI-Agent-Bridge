import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

let fc = null;
try {
  const mod = await import('fast-check');
  fc = mod.default ?? mod;
} catch {
  const fallbackPath = process.env.BRIDGE_FAST_CHECK_PATH;
  if (fallbackPath) {
    try {
      const mod = await import(pathToFileURL(fallbackPath).href);
      fc = mod.default ?? mod;
    } catch (fallbackError) {
      if (process.env.BRIDGE_REQUIRE_PROPERTY_TESTS === '1') {
        throw new Error(`fast-check is required when BRIDGE_REQUIRE_PROPERTY_TESTS=1 (failed to load BRIDGE_FAST_CHECK_PATH=${fallbackPath}: ${fallbackError?.message ?? fallbackError})`);
      }
    }
  } else if (process.env.BRIDGE_REQUIRE_PROPERTY_TESTS === '1') {
    throw new Error('fast-check is required when BRIDGE_REQUIRE_PROPERTY_TESTS=1');
  }
}

const [
  { splitTelegramReply },
  { splitTelegramHtmlWithMeta },
  { approvalScopeRecord, approvalScopeIsValid, approvalFingerprintInput },
  { prepareCloudArtifacts },
  { parseStructuredVerdict, parseBridgeReviewVerdict },
  { PRIVILEGED_MODES },
  { isBlockedTarget },
  { resolveTelegramDispatchRoute },
  { handleIngress },
] = await Promise.all([
  import('../src/reply-delivery.mjs'),
  import('../src/telegram-html-split.mjs'),
  import('../src/approval-fingerprint.mjs'),
  import('../src/cloud-artifact-attachment.mjs'),
  import('../src/verdict.mjs'),
  import('../src/ingress-helpers.mjs'),
  import('../src/ingress-wave11-guards.mjs'),
  import('../src/telegram-command-plane.mjs'),
  import('../src/ingress.mjs'),
]);

function hasUnpairedSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasBalancedTelegramHtmlTags(chunk) {
  if (/<[^>]*$/.test(chunk)) return false;
  if (/&[a-z]+$/i.test(chunk)) return false;
  const stack = [];
  const re = /<(\/?)(b|i|s|u|code|pre|a)(?:\s[^>]*)?>/gi;
  let m;
  while ((m = re.exec(chunk)) !== null) {
    const isClose = Boolean(m[1]);
    const name = m[2].toLowerCase();
    if (!isClose) {
      stack.push(name);
    } else {
      if (stack.length === 0 || stack[stack.length - 1] !== name) return false;
      stack.pop();
    }
  }
  return stack.length === 0;
}

const sha256Hex = s => createHash('sha256').update(s).digest('hex');

test('fast-check property suite (UTF-16 surrogates, HTML tag balancing, approval-fingerprint, redactLargeText 64KiB, verdict lookback)', {
  skip: fc ? false : 'fast-check not installed',
}, async (t) => {
  await t.test('1. reply-delivery splitTelegramReply never splits UTF-16 surrogate pairs', () => {
    const tokenArb = fc.constantFrom('word', 'alpha', ' ', '\n', '😀', '🧪', '🚀', '👨‍🔬', 'مرحبا', '```');
    fc.assert(
      fc.property(
        fc.array(tokenArb, { minLength: 10, maxLength: 160 }),
        fc.integer({ min: 20, max: 200 }),
        fc.integer({ min: 2, max: 6 }),
        (tokens, maxChars, maxChunks) => {
          const text = tokens.join('');
          assert.equal(hasUnpairedSurrogate(text), false);
          const chunks = splitTelegramReply(text, maxChars, maxChunks);
          assert.ok(chunks.length >= 1 && chunks.length <= maxChunks);
          for (const chunk of chunks) {
            assert.equal(hasUnpairedSurrogate(chunk), false, `unpaired surrogate in chunk: ${JSON.stringify(chunk)}`);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  await t.test('2. telegram-html-split splitTelegramHtmlWithMeta emits balanced HTML within maxChars and preserves surrogates', () => {
    const fragArb = fc.constantFrom(
      'hello ',
      'world\n',
      '<b>bold text</b> ',
      '<i>italic 😀</i> ',
      '<code>const x = 1;</code> ',
      '<pre>line1\nline2 🧪</pre>\n',
      '<a href="https://example.com/path/to/resource?q=1">link</a> ',
      '&amp; &lt;safe&gt; ',
      '🚀',
    );
    fc.assert(
      fc.property(
        fc.array(fragArb, { minLength: 6, maxLength: 80 }),
        fc.integer({ min: 45, max: 220 }),
        fc.integer({ min: 1, max: 6 }),
        (frags, maxChars, maxChunks) => {
          const html = frags.join('');
          const { chunks } = splitTelegramHtmlWithMeta(html, maxChars, maxChunks);
          assert.ok(chunks.length >= 1 && chunks.length <= maxChunks);
          for (const chunk of chunks) {
            assert.ok(chunk.length <= maxChars, `chunk length ${chunk.length} exceeded maxChars ${maxChars}`);
            assert.equal(hasUnpairedSurrogate(chunk), false);
            assert.equal(hasBalancedTelegramHtmlTags(chunk), true, `unbalanced HTML chunk: ${chunk}`);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  await t.test('3. approval-fingerprint is collision-free across distinct normalized scope records', () => {
    const scopeArb = fc.record({
      jobKey: fc.string({ minLength: 1, maxLength: 24 }),
      action: fc.constantFrom('builder-reviewer', 'autonomous-pipeline', 'system_control'),
      task: fc.string({ maxLength: 60 }),
      targetAgent: fc.constantFrom('codex', 'claude-code', 'dsh', 'gemini', ''),
      replyTarget: fc.constantFrom('telegram:1001:1', 'slack:C1:123', ''),
      fallback: fc.boolean(),
      maxCostUsd: fc.oneof(fc.constant(0), fc.constant('0'), fc.double({ min: 0, max: 100, noNaN: true })),
      writeScope: fc.array(fc.constantFrom('src/a.mjs', 'src/b.mjs', 'test/t.mjs'), { maxLength: 3 }),
      dataSources: fc.array(fc.constantFrom('repo', 'db', 'web'), { maxLength: 3 }),
      durationSeconds: fc.oneof(fc.constant(null), fc.integer({ min: 1, max: 3600 })),
    });
    fc.assert(
      fc.property(scopeArb, scopeArb, (a, b) => {
        const recA = approvalScopeRecord(a);
        const recB = approvalScopeRecord(b);
        if (!approvalScopeIsValid(recA) || !approvalScopeIsValid(recB)) return true;
        const fpA = approvalFingerprintInput(recA);
        const fpB = approvalFingerprintInput(recB);
        const canonicalEqual = JSON.stringify(recA) === JSON.stringify(recB);
        if (canonicalEqual) {
          assert.equal(fpA, fpB);
          assert.equal(sha256Hex(fpA), sha256Hex(fpB));
        } else {
          assert.notEqual(fpA, fpB);
          assert.notEqual(sha256Hex(fpA), sha256Hex(fpB));
        }
        return true;
      }),
      { numRuns: 100 },
    );
  });

  await t.test('4. redactLargeText chunk boundary safety at 65,536 chars never leaks straddling secrets or splits surrogates', () => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    fc.assert(
      fc.property(
        fc.integer({ min: -160, max: 160 }),
        fc.stringMatching(/^[A-Za-z0-9]{20,36}$/),
        fc.integer({ min: 40, max: 300 }),
        (offsetFrom64k, secretBody, suffixLen) => {
          const secret = `sk-boundary-${secretBody}`;
          const boundary = 65_536;
          const prefixLen = Math.max(100, boundary + offsetFrom64k - Math.floor(secret.length / 2));
          const text = `${'A'.repeat(prefixLen)}😀${secret}🧪${'B'.repeat(suffixLen)}`;
          const res = prepareCloudArtifacts({
            deliveryPayload: { ok: true, output: text },
            task: '/deep report',
            secrets: [secret],
            maxBytes: 512 * 1024,
          });
          assert.equal(res.artifact_status, 'ready');
          assert.equal(res.artifacts.length, 1);
          const decoded = decoder.decode(Buffer.from(res.artifacts[0].base64, 'base64'));
          assert.equal(decoded.includes(secret), false, 'secret leaked across 65,536-char redaction chunk boundary');
          assert.equal(hasUnpairedSurrogate(decoded), false, 'surrogate pair split at 65,536-char chunk boundary');
        },
      ),
      { numRuns: 55 },
    );
  });

  await t.test('5. verdict lookback guard rejects example/template/sample/quoted verdicts and accepts neutral ones', () => {
    const cueArb = fc.constantFrom('example', 'template', 'sample', 'quoted');
    const padArb = fc.stringMatching(/^[a-z0-9 :_-]{0,50}$/);
    const neutralPrefixArb = fc.stringMatching(/^[A-Za-z0-9 .,\n]{0,120}$/).filter(
      s => !/\b(example|template|sample|quoted)\b/i.test(s),
    );
    const validStructured = JSON.stringify({
      verdict_version: 1,
      status: 'succeeded',
      evidence: [{ kind: 'test', ref: 'test-1' }],
    });
    const validReview = JSON.stringify({
      schema: 'bridge.review.v1',
      verdict: 'approve',
      evidence: [{ kind: 'test', ref: 'review-1' }],
    });

    fc.assert(
      fc.property(cueArb, padArb, neutralPrefixArb, (cue, pad, neutral) => {
        const flaggedStructured = `${neutral}\n${cue} ${pad} ${validStructured}`;
        const flaggedReview = `${neutral}\n${cue} ${pad} ${validReview}`;
        assert.deepEqual(parseStructuredVerdict(flaggedStructured), {
          kind: 'malformed',
          issues: ['example_verdict_not_authoritative'],
        });
        assert.deepEqual(parseBridgeReviewVerdict(flaggedReview), {
          kind: 'malformed',
          issues: ['example_verdict_not_authoritative'],
        });

        const okStructured = parseStructuredVerdict(`${neutral}\n${validStructured}`);
        const okReview = parseBridgeReviewVerdict(`${neutral}\n${validReview}`);
        assert.equal(okStructured.kind, 'structured');
        assert.equal(okReview.kind, 'structured');
      }),
      { numRuns: 80 },
    );
  });
});

test('W12-B split-brain governance: PRIVILEGED_MODES, isBlockedTarget, and resolveTelegramDispatchRoute policy enforcement', async () => {
  assert.equal(PRIVILEGED_MODES.has('system_control'), true);
  assert.equal(PRIVILEGED_MODES.has('external_review_consensus'), true);

  assert.equal(isBlockedTarget({ target: 'hex', env: { HEX_ENABLED: '1' }, isOwner: true, source: 'telegram' }).blocked, true);
  assert.equal(isBlockedTarget({ target: 'muse', env: { MUSE_WEBHOOK_URL: 'https://example.invalid' }, isOwner: true, source: 'telegram' }).blocked, true);
  assert.equal(isBlockedTarget({ target: 'muse', env: { MUSE_ENABLED: '1' }, isOwner: false, source: 'notion-webhook' }).blocked, true);

  const deniedRoute = resolveTelegramDispatchRoute({
    effectiveText: 'observe screen with freefall',
    env: { GEMINI_API_KEY: 'test-key' },
    isOwner: true,
  });
  assert.equal(deniedRoute.policyAllowed, false);
  assert.equal(deniedRoute.smartRoute.task_taxonomy.policy_allowed, false);

  // Ingress blocks dispatch when resolveTelegramDispatchRoute policy denies it
  const dispatched = [];
  const replies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) replies.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  try {
    const state = {
      async getClientProfile() { return { first_use_notified_at: Date.now() }; },
      async recordTelegramUserActivity() {},
      async recordCrossChannelActivity() {},
      async dispatchEvent(...args) { dispatched.push(args); return { status: 'queued' }; },
    };
    const res = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'sec' },
      body: JSON.stringify({
        update_id: 9912,
        message: { message_id: 9912, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, text: 'observe screen with freefall' },
      }),
    }), {
      TELEGRAM_WEBHOOK_SECRET: 'sec',
      TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'bot-tok',
      BRIDGE_STATE: { getByName: () => state },
    }, null);
    assert.equal(res.status, 200);
    assert.equal(dispatched.length, 0);
    assert.match(replies.join('\n'), /Routing blocked/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
