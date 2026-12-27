import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    }
    if (specifier.endsWith('.sql')) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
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
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(fs.readFileSync(new URL(url), 'utf8'))};`,
      };
    }
    return nextLoad(url, context);
  },
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripJsComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1');
}

// Construct synthetic token-shaped placeholders dynamically so secret scanners stay clean.
const FAKE_OPENAI_KEY = ['sk', 'proj', 'TESTONLYPLACEHOLDER00001111'].join('-');
const FAKE_BEARER_SECRET = ['tok', 'w28', 'REDACTEDPLACEHOLDER9988'].join('_');

const [
  remindersMod,
  { buildPersistedArtifactEntries, executeDrainPendingDeliveries, sha256HexSync },
  { handleEmailWebhookDispatch, isBlockedTarget },
  { LIVE_GEMINI_VISION_MODELS, GEMINI_INLINE_MAX_BYTES, callGeminiFilesDetailed },
  { ClaimTable, DedupStore, createEnvelope, verifyEnvelope },
  { canonicalJcs, hmacSha256Hex },
  { normalizeDimension },
  { boundedAuditDetail, sanitizeConversationContent },
  { executeOnCloud },
  { handleIngress },
  { solveTelegramInvoice },
  { MIGRATION_ORDER },
] = await Promise.all([
  import('../src/telegram-reminders.mjs'),
  import('../src/outbox-artifact-store.mjs'),
  import('../src/ingress-wave11-guards.mjs'),
  import('../src/gemini-files.mjs'),
  import('../src/agent-mesh.mjs'),
  import('../src/security.mjs'),
  import('../src/domain-reasoning.mjs'),
  import('../src/worker-gates.mjs'),
  import('../src/cloud-executor.mjs'),
  import('../src/ingress.mjs'),
  import('../src/telegram-arithmetic.mjs'),
  import('../src/worker.mjs'),
]);

test('P10-MOD-03/04/09: reminder lease fencing, chatId fail-closed, and removed legacy exports', () => {
  assert.equal(
    Object.hasOwn(remindersMod, 'collectDueReminders'),
    false,
    'collectDueReminders must no longer be exported',
  );
  assert.equal(
    Object.hasOwn(remindersMod, 'resetStuckSendingReminders'),
    false,
    'resetStuckSendingReminders must no longer be exported',
  );

  const sql = new DatabaseSync(':memory:');
  try {
    remindersMod.ensureRemindersSchema(sql);
    const now = 1_770_000_000_000;
    const created = remindersMod.createReminder(sql, {
      userId: 'u-w28',
      chatId: 'c-w28',
      text: 'Check lease fencing',
      dueAt: now - 1_000,
      now: now - 10_000,
    });
    assert.equal(created.ok, true);
    const id = created.reminder.id;

    const claimed = remindersMod.claimReminderWithLease(sql, { id, now });
    assert.equal(claimed?.claimed, true, 'expected reminder claim to succeed');
    assert.ok(claimed?.leaseGeneration >= 1, 'expected valid claimed reminder with leaseGeneration >= 1');

    // Missing, 0, and -1 leaseGeneration must be rejected by both mutators.
    for (const badGen of [undefined, null, 0, -1]) {
      const fired = remindersMod.markReminderFired(sql, { id, now, leaseGeneration: badGen });
      assert.equal(fired, false, `markReminderFired must reject leaseGeneration=${String(badGen)}`);

      const failed = remindersMod.markReminderSendFailed(sql, { id, now, leaseGeneration: badGen });
      assert.equal(failed?.ok, false, `markReminderSendFailed must reject leaseGeneration=${String(badGen)}`);
    }

    // Valid lease generation succeeds.
    assert.equal(remindersMod.markReminderFired(sql, { id, now, leaseGeneration: claimed.leaseGeneration }), true);

    // Insert an ambiguous reminder row and verify list/resolve fail closed without chatId.
    const ambId = 'rem_amb_w28';
    sql.prepare(
      `INSERT INTO telegram_reminders (id, user_id, chat_id, text, due_at, created_at, is_guest, status, updated_at, retry_count, lease_generation)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'ambiguous', ?, 1, 2)`,
    ).run(ambId, 'u-w28', 'c-w28', 'Ambiguous item', now, now - 5_000, now);

    for (const missingChatId of [undefined, null, '', '   ']) {
      assert.deepEqual(
        remindersMod.listAmbiguousReminders(sql, { userId: 'u-w28', chatId: missingChatId }),
        [],
        `listAmbiguousReminders must fail closed for chatId=${String(missingChatId)}`,
      );
      const resolved = remindersMod.resolveAmbiguousReminder(sql, {
        userId: 'u-w28',
        chatId: missingChatId,
        id: ambId,
        resolution: 'retry',
        now,
      });
      assert.equal(
        resolved?.ok,
        false,
        `resolveAmbiguousReminder must fail closed for chatId=${String(missingChatId)}`,
      );
    }

    // With explicit matching chatId, list & resolve succeed.
    const found = remindersMod.listAmbiguousReminders(sql, { userId: 'u-w28', chatId: 'c-w28' });
    assert.equal(found.length, 1);
    const resolvedOk = remindersMod.resolveAmbiguousReminder(sql, {
      userId: 'u-w28',
      chatId: 'c-w28',
      id: ambId,
      resolution: 'cancel',
      now,
    });
    assert.equal(resolvedOk?.ok, true);
  } finally {
    sql.close();
  }
});

test('P10-MOD-05/06: outbox-artifact-store redacts last_error and hashes redacted finalBytes', async () => {
  const rawText = `report payload token=${FAKE_BEARER_SECRET} end`;
  const rawBytes = new TextEncoder().encode(rawText);
  const rawSha = sha256HexSync(rawBytes);

  const entries = buildPersistedArtifactEntries(
    [{
      filename: 'status.txt',
      mimeType: 'text/plain',
      kind: 'document',
      base64: Buffer.from(rawBytes).toString('base64'),
      required: true,
    }],
    { secrets: [FAKE_BEARER_SECRET] },
  );
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(!entry.content_redacted.includes(FAKE_BEARER_SECRET), 'content_redacted must redact secret');
  const redactedBytes = new TextEncoder().encode(entry.content_redacted);
  assert.equal(entry.sha256, sha256HexSync(redactedBytes), 'sha256 must be computed from redacted finalBytes');
  assert.notEqual(entry.sha256, rawSha, 'sha256 must not reflect unredacted raw bytes');

  const delivered = [];
  const fakeRow = {
    id: 1,
    job_key: 'job-w28-outbox',
    job_status: 'failed',
    reply_target: 'telegram:12345',
    payload_json: JSON.stringify({ task: 'run job' }),
    result_json: null,
    last_error: `upstream failure Bearer ${FAKE_BEARER_SECRET}`,
    target_agent: 'auto',
    provider: 'test',
    artifact_meta_json: '[]',
    artifact_states_json: '[]',
    text_sent: 0,
    sent_message_ids_json: '[]',
  };
  const fakeState = {
    env: {},
    sensitiveValues: [FAKE_BEARER_SECRET],
    ctx: { storage: { sql: {} } },
    controlMode: () => 'RUNNING',
    claimDeliveryIntent: () => true,
    saveDeliveryProgress: () => {},
    recordDeliveryOutcome: () => {},
    markDeliverySent: () => {},
    markDeliveryFailed: () => {},
    markDeliveryAmbiguous: () => {},
  };

  await executeDrainPendingDeliveries(fakeState, {
    now: 1_770_000_000_000,
    limit: 5,
    selectEligibleOutboxBatch: () => ({ rows: [fakeRow], orphanSkipped: 0 }),
    deliverReplyTarget: async (args) => {
      delivered.push(args);
      return { delivered: true, text_sent: true, sent_message_ids: [101], artifact_states: [] };
    },
    redactSensitiveText: (val, secrets) => {
      let s = String(val ?? '');
      for (const sec of secrets) if (sec) s = s.replaceAll(sec, '[REDACTED]');
      return s;
    },
    safeJsonParse: (raw, fallback) => {
      try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
    },
  });

  assert.equal(delivered.length, 1);
  assert.ok(
    !String(delivered[0].resultSummary ?? '').includes(FAKE_BEARER_SECRET),
    'executeDrainPendingDeliveries must redact last_error before passing resultSummary',
  );
  assert.ok(String(delivered[0].resultSummary ?? '').includes('[REDACTED]'));
});

test('P10-MOD-07/14: email webhook logs cross-channel only when authorized + allowlisted; isBlockedTarget avoids hardcoded approval', async () => {
  const makeState = () => {
    const crossChannelLogs = [];
    return {
      crossChannelLogs,
      getState: () => ({
        dispatchEvent: async () => ({ accepted: true, deduplicated: false }),
        recordCrossChannelActivity: async (entry) => { crossChannelLogs.push(entry); },
      }),
    };
  };

  // Unauthorized sender must NOT record cross-channel activity.
  const unauth = makeState();
  const resUnauth = await handleEmailWebhookDispatch({
    payload: { provider: 'gmail', task: 'hello', sender: 'stranger@example.com' },
    eventId: 'evt-unauth-1',
    emailSenderCheck: { authorized: false, sender: null },
    env: {},
    ctx: null,
    state: unauth.getState,
    routePath: '/webhooks/email',
  });
  assert.ok(resUnauth.status >= 200 && resUnauth.status < 300);
  assert.equal(unauth.crossChannelLogs.length, 0, 'unauthorized email must not log recordCrossChannelActivity');

  // Authorized sender with spoofed provider must only log allowlisted gmail/outlook (or skip).
  const spoofed = makeState();
  await handleEmailWebhookDispatch({
    payload: { provider: 'evil-spoofed-channel', task: 'hello', sender: 'owner@example.com' },
    eventId: 'evt-spoof-1',
    emailSenderCheck: { authorized: true, sender: 'owner@example.com' },
    env: {},
    ctx: null,
    state: spoofed.getState,
    routePath: '/webhooks/email',
  });
  for (const log of spoofed.crossChannelLogs) {
    assert.ok(
      log.channel === 'gmail' || log.channel === 'outlook',
      `channel must be allowlisted gmail/outlook, got ${String(log.channel)}`,
    );
  }

  // Authorized gmail & outlook log with expected allowlisted channel.
  for (const provider of ['gmail', 'outlook']) {
    const okState = makeState();
    await handleEmailWebhookDispatch({
      payload: { provider, task: 'legit email', sender: 'owner@example.com' },
      eventId: `evt-ok-${provider}`,
      emailSenderCheck: { authorized: true, sender: 'owner@example.com' },
      env: {},
      ctx: null,
      state: okState.getState,
      routePath: '/webhooks/email',
    });
    assert.equal(okState.crossChannelLogs.length, 1);
    assert.equal(okState.crossChannelLogs[0].channel, provider);
  }

  // P10-MOD-14: source must not hardcode optedIn: true, humanApproved: true inside isBlockedTarget.
  const guardsSrc = readRepoFile('src/ingress-wave11-guards.mjs');
  const fnMatch = guardsSrc.match(/export function isBlockedTarget[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'expected isBlockedTarget definition');
  assert.ok(!/optedIn\s*:\s*true/.test(fnMatch[0]), 'isBlockedTarget must not hardcode optedIn: true');
  assert.ok(!/humanApproved\s*:\s*true/.test(fnMatch[0]), 'isBlockedTarget must not hardcode humanApproved: true');

  const museBlocked = isBlockedTarget({ target: 'muse', env: {}, isOwner: false, source: 'email' });
  assert.equal(museBlocked.blocked, true, 'unapproved muse target must stay blocked');
});

test('P10-MOD-01/11: gemini-files enforces LIVE_GEMINI_VISION_MODELS allowlist and sets fileName before validFileUri', async () => {
  const seenUrls = [];
  const fakeBytes = new Uint8Array(GEMINI_INLINE_MAX_BYTES + 16);
  fakeBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const env = { GEMINI_API_KEY: ['AIza', 'FAKEKEYPLACEHOLDER00000000000000'].join(''), GEMINI_FILES_API_ENABLED: '1', GEMINI_VISION_MODEL: 'evil-env-model' };

  // Part A: valid file.name + invalid file.uri must STILL issue DELETE cleanup.
  const invalidUriFetch = async (url, init = {}) => {
    const u = String(url);
    seenUrls.push(`${init.method || 'GET'} ${u}`);
    if (u.includes('/upload/v1beta/files') && !u.includes('session=')) {
      return new Response('', {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?session=w28' },
      });
    }
    if (u.includes('session=w28')) {
      return new Response(JSON.stringify({
        file: {
          name: 'files/abc123def456',
          uri: 'https://evil.example/not-google',
          state: 'ACTIVE',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (init.method === 'DELETE') {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const invalidRes = await callGeminiFilesDetailed(env, fakeBytes, 'image/png', 'describe', {
    fetchImpl: invalidUriFetch,
  });
  assert.notEqual(invalidRes.status, 'ok');
  assert.equal(invalidRes.status, 'failed');
  assert.ok(
    seenUrls.some((u) => u.startsWith('DELETE ') && u.includes('/v1beta/files/abc123def456')),
    `expected DELETE cleanup for valid fileName despite invalid uri; saw: ${seenUrls.join(' | ')}`,
  );

  // Part B: non-allowlisted models in env / opts.models must never be sent to generateContent.
  const genUrls = [];
  const modelCheckFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/upload/v1beta/files') && !u.includes('session=')) {
      return new Response('', {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?session=w28m' },
      });
    }
    if (u.includes('session=w28m')) {
      return new Response(JSON.stringify({
        file: {
          name: 'files/modelcheck123',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/modelcheck123',
          state: 'ACTIVE',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes(':generateContent')) {
      genUrls.push(u);
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok-vision' }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (init.method === 'DELETE') return new Response('{}', { status: 200 });
    return new Response('{}', { status: 404 });
  };

  await callGeminiFilesDetailed(env, fakeBytes, 'image/png', 'describe', {
    fetchImpl: modelCheckFetch,
    models: ['evil-non-allowlisted-model', LIVE_GEMINI_VISION_MODELS[0]],
  });
  assert.ok(genUrls.length >= 1, 'expected at least one allowlisted generateContent call');
  for (const u of genUrls) {
    assert.ok(!u.includes('evil-non-allowlisted-model'), `non-allowlisted opt model leaked: ${u}`);
    assert.ok(!u.includes('evil-env-model'), `non-allowlisted env model leaked: ${u}`);
    assert.ok(
      LIVE_GEMINI_VISION_MODELS.some((m) => u.includes(`/models/${m}:generateContent`)),
      `called model must be in LIVE_GEMINI_VISION_MODELS: ${u}`,
    );
  }
});

test('P10-MOD-02/08: agent-mesh rejects bare shared secret, invalid ttl_hops, dedup collisions, and >300s merge leases', async () => {
  const now = 1_770_000_000_000;
  const shared = 'mesh-shared-test-key-placeholder';
  const perAgent = {
    alpha: 'mesh-alpha-test-key-placeholder',
    beta: 'mesh-beta-test-key-placeholder',
  };
  const secretForAgent = (agent) => perAgent[agent] ?? null;

  // Bare shared secret must be rejected by default (both createEnvelope and verifyEnvelope).
  await assert.rejects(
    () => createEnvelope({
      from: 'alpha',
      to: 'beta',
      kind: 'task.ping',
      payload: { ping: 1 },
      ttlHops: 2,
      nowMs: now,
      secret: shared,
    }),
    /per-agent signing secret|shared/i,
  );
  const unsignedBare = {
    v: 1,
    id: 'bare-1',
    from: 'alpha',
    to: 'beta',
    kind: 'task.ping',
    correlation_id: 'bare-1',
    hlc: { ms: now, counter: 0, node: 'alpha' },
    ttl_hops: 2,
    issued_at_ms: now,
    expires_at_ms: now + 60_000,
    payload: { ping: 1 },
  };
  const bareEnv = {
    ...unsignedBare,
    signature: await hmacSha256Hex(shared, canonicalJcs(unsignedBare)),
  };
  const bareVerify = await verifyEnvelope(bareEnv, { secret: shared, nowMs: now });
  assert.equal(bareVerify.ok, false, 'verifyEnvelope must reject bare shared secret by default');

  // Invalid ttl_hops values (0, -1, 1.5, '2', NaN, Infinity) must be rejected.
  const validEnv = await createEnvelope({
    from: 'alpha',
    to: 'beta',
    kind: 'task.ping',
    payload: { ok: true },
    ttlHops: 3,
    nowMs: now,
    secretForAgent,
  });
  assert.equal((await verifyEnvelope(validEnv, { secretForAgent, nowMs: now })).ok, true);

  for (const badTtl of [0, -1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY]) {
    const tampered = { ...validEnv, ttl_hops: badTtl };
    const res = await verifyEnvelope(tampered, { secretForAgent, nowMs: now });
    assert.equal(res.ok, false, `verifyEnvelope must reject ttl_hops=${String(badTtl)}`);
  }

  // Collision-free DedupStore keys.
  const dedup = new DedupStore();
  assert.equal(dedup.checkAndMark({ from: 'a:b', id: 'c' }, now).duplicate, false);
  assert.equal(dedup.checkAndMark({ from: 'a', id: 'b:c' }, now).duplicate, false, 'DedupStore must not collide on colon boundaries');
  assert.equal(dedup.checkAndMark({ from: 'a:b', id: 'c' }, now).duplicate, true);

  // ClaimTable.merge() 300s cap.
  const claims = new ClaimTable();
  claims.merge([
    {
      task_id: 'task-far-future',
      agent: 'alpha',
      claimed_at_ms: now,
      expires_at_ms: now + 99_999_999,
      hlc: { ms: now, counter: 0, node: 'alpha' },
    },
  ], now);
  const snap = claims.snapshot(now);
  if (snap.length > 0) {
    assert.ok(
      snap[0].expires_at_ms <= now + 300_000,
      `ClaimTable.merge() must cap expires_at_ms <= now + 300_000, got delta=${snap[0].expires_at_ms - now}`,
    );
  }
});

test('P10-MOD-12/13/15: domain-reasoning Object.hasOwn, worker-gates boundedAuditDetail, sanitizeConversationContent', () => {
  // P10-MOD-12: prototype keys must throw.
  for (const protoKey of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.throws(
      () => normalizeDimension(protoKey),
      /unknown SI dimension/i,
      `normalizeDimension('${protoKey}') must throw via Object.hasOwn`,
    );
  }
  assert.deepEqual(normalizeDimension('mass'), { M: 1, L: 0, T: 0, I: 0, Theta: 0, N: 0, J: 0 });

  // P10-MOD-13: boundedAuditDetail survives circular refs + BigInt and redacts truncated core fields.
  const circular = {
    job_id: `job-${FAKE_BEARER_SECRET}`,
    event: `evt-${FAKE_BEARER_SECRET}`,
    agent: 'auto',
    status: 'failed',
    latency_ms: 42n,
    created_at: 1_770_000_000_000,
    huge: 'x'.repeat(5000),
  };
  circular.self = circular;
  const serialized = boundedAuditDetail(circular, [FAKE_BEARER_SECRET]);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.truncated, true);
  assert.ok(!serialized.includes(FAKE_BEARER_SECRET), 'truncated core fields must be redacted');

  // P10-MOD-15: sanitizeConversationContent strips ANSI OSC and bidi isolate chars U+2066-U+2069.
  const dirty = 'ok\x1b]0;spoof-title\x07mid\x1b]52;c;YWJj\x1b\\\u2066LTR\u2067RTL\u2068FSI\u2069end';
  const clean = sanitizeConversationContent(dirty, [], 4000);
  assert.ok(!clean.includes('spoof-title'), 'ANSI OSC BEL sequence must be stripped');
  assert.ok(!clean.includes('YWJj'), 'ANSI OSC ST sequence must be stripped');
  assert.ok(!/[\u2066-\u2069]/.test(clean), 'bidi isolate chars U+2066-U+2069 must be stripped');
  assert.ok(clean.includes('ok') && clean.includes('end'));
});

test('AI-01: cloud-executor gates paid OpenAI behind ALLOW_PAID_OPENAI === "1"', async () => {
  const seenUrls = [];
  const mockFetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('api.openai.com')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'paid-openai-response' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('ovh.net')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'free-ovh-fallback' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 503 });
  };

  for (const flag of [undefined, '', '0', 'true', 'yes']) {
    seenUrls.length = 0;
    const res = await executeOnCloud({
      env: {
        OPENAI_API_KEY: FAKE_OPENAI_KEY,
        ...(flag !== undefined ? { ALLOW_PAID_OPENAI: flag } : {}),
        ENABLE_OVHCLOUD_KEYLESS: '1',
      },
      job: {
        key: 'w28-ai01',
        task: 'Say hello in one word',
        target_agent: 'chatgpt-cloud',
      },
      fetchImpl: mockFetch,
    });
    assert.ok(
      !seenUrls.some((u) => u.includes('api.openai.com')),
      `api.openai.com must NOT be called when ALLOW_PAID_OPENAI=${String(flag)}`,
    );
    assert.equal(res?.fallback_from, 'paid_openai_gated_off');
  }
});

test('P11-SEAM-01 & P11-SEAM-02: cloud_failover_eligible/retry_on_cloud wiring and zero unguarded Buffer. calls', () => {
  const ingressSrc = readRepoFile('src/ingress.mjs');
  assert.match(ingressSrc, /cloud_failover_eligible/, 'ingress.mjs must forward cloud_failover_eligible');
  assert.match(ingressSrc, /retry_on_cloud/, 'ingress.mjs must forward retry_on_cloud');

  const workerSrc = readRepoFile('src/worker.mjs');
  assert.match(workerSrc, /cloud_failover_eligible|retry_on_cloud|unclaimedLocalFailover/, 'worker.mjs must handle cloud failover');

  for (const rel of ['src/false-success-trigger.mjs', 'src/output-classifier.mjs', 'src/protocol.mjs']) {
    const code = stripJsComments(readRepoFile(rel));
    const lines = code.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/\bBuffer\./.test(lines[i])) {
        const window = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
        assert.match(
          window,
          /typeof\s+Buffer\s*!==\s*['"]undefined['"]|globalThis\.Buffer\?/,
          `${rel}:${i + 1} has unguarded Buffer. call: ${lines[i].trim()}`,
        );
      }
    }
  }
});

test('P11-LIVE-03/05: GET /, /robots.txt, 404 CSP + no-store, and /.well-known/* cache + CORS headers', async () => {
  const env = {
    A2A_JWS_PUBLIC_JWK: JSON.stringify({
      kty: 'EC',
      crv: 'P-256',
      x: 'AA',
      y: 'BB',
      kid: 'w28-kid',
      use: 'sig',
      alg: 'ES256',
    }),
  };

  for (const route of ['/', '/robots.txt', '/nonexistent-w28-check']) {
    const res = await handleIngress(new Request(`https://bridge.example.com${route}`), env);
    assert.ok(res.headers.get('content-security-policy'), `${route} must emit Content-Security-Policy`);
    assert.match(
      String(res.headers.get('cache-control') ?? ''),
      /\bno-store\b/i,
      `${route} must emit Cache-Control: no-store`,
    );
  }

  for (const endpoint of ['/.well-known/agent-card.json', '/.well-known/jwks.json']) {
    const res = await handleIngress(new Request(`https://bridge.example.com${endpoint}`), env);
    assert.equal(res.status, 200, `${endpoint} should return 200`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*', `${endpoint} must emit CORS *`);
    assert.match(
      String(res.headers.get('cache-control') ?? ''),
      /public,\s*max-age=300/i,
      `${endpoint} must emit Cache-Control: public, max-age=300`,
    );
  }
});

test('P11-RUN-01/04: cross-platform python3 fallback and verify-a2a crypto?.subtle?.importKey guard', () => {
  const w10dSrc = readRepoFile('test/w10-d-local-sync.test.mjs');
  assert.match(
    w10dSrc,
    /python3/,
    'test/w10-d-local-sync.test.mjs must include python3 fallback for Linux',
  );

  const verifyA2aSrc = readRepoFile('scripts/verify-a2a.mjs');
  assert.match(
    verifyA2aSrc,
    /crypto\?\.subtle\?\.importKey|typeof\s+crypto\?\.subtle\?\.importKey\s*===\s*['"]function['"]|!crypto\?\.subtle\?\.importKey/,
    'scripts/verify-a2a.mjs must guard crypto?.subtle?.importKey before try/catch',
  );
  const guardIdx = verifyA2aSrc.search(/crypto\?\.subtle\?\.importKey/);
  const callIdx = verifyA2aSrc.indexOf("subtle.importKey('jwk'");
  assert.ok(guardIdx > -1 && callIdx > -1 && guardIdx < callIdx, 'importKey guard must precede importKey call');
});

test('P10-SKL-01/02/06, P10-DEP-01, P10-DOC-01..08, P10-AUX-01/07 repository integrity', () => {
  // Skills frontmatter & hygiene
  const skillsDir = path.join(REPO_ROOT, 'skills');
  const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(skillDirs.length >= 8, `expected >= 8 skills, got ${skillDirs.length}`);
  for (const dir of skillDirs) {
    const content = readRepoFile(`skills/${dir.name}/SKILL.md`);
    assert.match(content, /^---\r?\n[\s\S]*?name:\s*\S+[\s\S]*?description:\s*\S+[\s\S]*?\r?\n---/, `${dir.name} must have YAML frontmatter`);
    assert.match(content, /requires:\s*\r?\n[\s\S]*?env:/, `${dir.name} must declare requires.env`);
    assert.ok(!/sk-proj-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}/.test(content), `${dir.name} must not leak real secret tokens`);
  }

  // Dependencies integrity
  const pkg = JSON.parse(readRepoFile('package.json'));
  const lock = JSON.parse(readRepoFile('package-lock.json'));
  assert.ok(pkg.engines?.node?.includes('24'), 'package.json engines.node must target >=24');
  assert.ok(pkg.overrides?.ws, 'package.json must pin ws override');
  assert.equal(lock.lockfileVersion, 3, 'package-lock.json must be lockfileVersion 3');
  assert.equal(pkg.version, lock.version, 'package.json and package-lock.json versions must match');

  // Docs hygiene
  const readmeEn = readRepoFile('README.md');
  assert.ok(!/[\u0600-\u06FF]/.test(readmeEn), 'README.md (English) must contain zero Arabic characters');
  for (const doc of [
    'README.ar.md',
    'CHANGELOG.md',
    'docs/CLAIMS.md',
    'docs/ARCHITECTURE-STATUS.md',
    'docs/PLUGIN-SDK.md',
    'docs/OWNER-CHANGE-LOG.md',
    'docs/SECURITY.md'.replace('docs/', ''),
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, doc)), `expected required doc: ${doc}`);
    assert.ok(readRepoFile(doc).length > 100, `expected non-empty doc: ${doc}`);
  }

  // Aux: Oracle bootstrap, monotonic migrations, zero-cost evals
  const oracleSh = readRepoFile('deploy/oracle-ubuntu-24x7-bootstrap.sh');
  assert.match(oracleSh, /set -euo pipefail/, 'oracle bootstrap must set -euo pipefail');
  assert.match(oracleSh, /node_24\.x/, 'oracle bootstrap must install Node 24');
  assert.match(oracleSh, /signed-by=\/etc\/apt\/keyrings\/nodesource\.gpg/, 'oracle bootstrap must use signed NodeSource keyring');
  const oracleCode = oracleSh.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(oracleCode, /curl[^|\n]*\|[^\n]*bash/i, 'oracle bootstrap must not pipe curl to bash');

  const migrationFiles = fs.readdirSync(path.join(REPO_ROOT, 'migrations'))
    .filter((f) => /^\d{4}-.*\.sql$/.test(f))
    .sort();
  assert.ok(migrationFiles.length >= 18, `expected >= 18 migrations, got ${migrationFiles.length}`);
  assert.ok(MIGRATION_ORDER.includes('0018-query-indexes.sql'));
  for (let i = 0; i < migrationFiles.length; i += 1) {
    assert.ok(
      migrationFiles[i].startsWith(`${String(i + 1).padStart(4, '0')}-`),
      `migration sequence gap at index ${i}: ${migrationFiles[i]}`,
    );
  }

  const evalsPath = path.join(REPO_ROOT, 'evals/run-zero-cost-evals.mjs');
  assert.equal(fs.existsSync(evalsPath), true, 'evals/run-zero-cost-evals.mjs must exist');
  assert.ok(readRepoFile('evals/run-zero-cost-evals.mjs').length > 200);
});

test('telegram-arithmetic: undiacritized تضاف and diacritized تُضاف invoices both evaluate to "47.4"', () => {
  const undiacritized = 'فاتورة فيها 2 قطعة بسعر 10 للقطعة و 1 قطعة بسعر 15 للقطعة. يطبق خصم 10% على المجموع ثم تضاف رسوم توصيل 15.90. ما المبلغ النهائي؟ أجب برقم فقط.';
  const diacritized = 'فاتورة فيها 2 قطعة بسعر 10 للقطعة و 1 قطعة بسعر 15 للقطعة. يُطبق خصم 10% على المجموع ثم تُضاف رسوم توصيل 15.90. ما المبلغ النهائي؟ أجب برقم فقط.';
  assert.equal(solveTelegramInvoice(undiacritized), '47.4');
  assert.equal(solveTelegramInvoice(diacritized), '47.4');
});
