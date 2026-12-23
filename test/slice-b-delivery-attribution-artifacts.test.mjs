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

const {
  buildTelegramProgressNotice,
  computeLatencyPercentiles,
  createSingleFinalGuard,
  deliverReplyTarget,
  deliverViaOutbox,
  recordTelegramReplyDelivery,
  sendTelegramMedia,
} = await import('../src/reply-delivery.mjs');
const { prepareCloudArtifacts, splitUtf8ByBytes, utf8ByteLength } = await import('../src/cloud-artifact-attachment.mjs');
const { runCloudExecutionForJob } = await import('../src/mcp.mjs');
const { runTelegramSuperpower, verifySupportingSources } = await import('../src/telegram-superpower.mjs');
const {
  MAX_ARTIFACT_JSON_BYTES,
  extractRequestedFilename,
  normalizeArtifacts,
  parseFileCreationRequest,
  sanitizeArtifactFilename,
  utf8ToBase64,
} = await import('../src/telegram-artifacts.mjs');
const { executeOnCloud } = await import('../src/cloud-executor.mjs');
const {
  buildTelegramPrivacyReply,
  resolveTelegramPrivacyState,
  shouldAutoSaveIdentity,
  telegramFirstUseNotice,
  telegramWelcome,
} = await import('../src/telegram-identity.mjs');
const { extractSafeUrls } = await import('../src/telegram-web-research.mjs');
const { buildTelegramHelpReply, resolveTelegramCommandPlane } = await import('../src/telegram-command-plane.mjs');
const { splitTelegramHtml, splitTelegramHtmlWithMeta } = await import('../src/telegram-format.mjs');
const { renderTelegramReply } = await import('../src/telegram-renderer.mjs');
const { BridgeState } = await import('../src/worker.mjs');

function createRig(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        } finally {
          txDepth--;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { TELEGRAM_BOT_TOKEN: 'fake-token', TELEGRAM_SUPERPOWER_ENABLED: '1', ...envExtra };
  const doInstance = new BridgeState(ctx, env);
  doInstance.setControlMode('RUNNING');
  return { db, env, doInstance };
}

test('B02: attachment failure (400/503/transport) never reports delivered=true or outbox=sent', async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const [status, expectOutbox, expectAmbiguous] of [
      [400, 'failed', false],
      [503, 'ambiguous', true],
      [0, 'ambiguous', true],
    ]) {
      const rig = createRig();
      globalThis.fetch = async (url) => {
        const method = String(url).split('/').pop();
        if (method === 'sendMessage') return Response.json({ ok: true, result: { message_id: 101 } });
        if (status === 0) throw new Error('transport down');
        return Response.json({ ok: false, description: `err_${status}` }, { status });
      };
      const intent = rig.doInstance.enqueueDeliveryIntent(`b02-${status}`, 'telegram:123456:99', 'summary');
      const res = await deliverViaOutbox({
        state: rig.doInstance,
        intent,
        env: { TELEGRAM_BOT_TOKEN: 'fake' },
        replyTarget: 'telegram:123456:99',
        idempotencyKey: `b02-${status}`,
        taskSummary: '/file budget.csv',
        resultSummary: 'Created budget.csv',
        ok: true,
        provider: 'dsh',
        body: { artifacts: [{ filename: 'budget.csv', base64: utf8ToBase64('a,b\n1,2\n') }] },
      });
      assert.equal(res.delivered, false, `status=${status} must not report delivered=true`);
      assert.equal(res.outbox_status, expectOutbox, `status=${status} outbox mismatch`);
      assert.equal(res.ambiguous, expectAmbiguous, `status=${status} ambiguous mismatch`);
      assert.equal(rig.doInstance.listDeliveryOutbox(`b02-${status}`)[0].status, expectOutbox);
      rig.db.close();
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B02: 3-file partial failure records per-file state and retry skips #1 and #3 (no duplicate resend)', async () => {
  const origFetch = globalThis.fetch;
  try {
    const rig = createRig();
    const uploaded = [];
    let failSecond = true;
    globalThis.fetch = async (url, init) => {
      const method = String(url).split('/').pop();
      if (method === 'sendDocument') {
        const file = init.body.get('document');
        uploaded.push(file.name);
        if (failSecond && file.name === 'part2.csv') {
          return Response.json({ ok: false, description: 'bad_request' }, { status: 400 });
        }
        return Response.json({ ok: true, result: { message_id: 200 + uploaded.length } });
      }
      return Response.json({ ok: true, result: { message_id: 500 } });
    };

    const artifacts = ['part1.csv', 'part2.csv', 'part3.csv'].map(name => ({
      filename: name,
      base64: utf8ToBase64(`data for ${name}\n`),
    }));
    const intent = rig.doInstance.enqueueDeliveryIntent('b02-3file', 'telegram:123:1', 'bundle');
    const first = await deliverViaOutbox({
      state: rig.doInstance,
      intent,
      env: { TELEGRAM_BOT_TOKEN: 'fake' },
      replyTarget: 'telegram:123:1',
      idempotencyKey: 'b02-3file',
      taskSummary: '/file batch',
      resultSummary: 'Bundle',
      ok: true,
      provider: 'codex',
      body: { artifacts },
    });
    assert.equal(first.delivered, false);
    assert.equal(first.outbox_status, 'failed');
    assert.equal(first.artifacts_sent, 2);
    assert.equal(first.artifacts_total, 3);
    assert.equal(first.artifact_states[0].status, 'sent');
    assert.equal(first.artifact_states[1].status, 'failed');
    assert.equal(first.artifact_states[2].status, 'sent');
    assert.deepEqual(uploaded, ['part1.csv', 'part2.csv', 'part3.csv']);

    // Retry with persisted artifact_states: ONLY part2.csv should be uploaded!
    uploaded.length = 0;
    failSecond = false;
    const second = await deliverViaOutbox({
      state: rig.doInstance,
      intent,
      env: { TELEGRAM_BOT_TOKEN: 'fake' },
      replyTarget: 'telegram:123:1',
      idempotencyKey: 'b02-3file',
      taskSummary: '/file batch',
      resultSummary: 'Bundle',
      ok: true,
      provider: 'codex',
      body: { artifacts, artifact_states: first.artifact_states },
    });
    assert.equal(second.delivered, true);
    assert.equal(second.outbox_status, 'sent');
    assert.equal(second.artifacts_sent, 3);
    assert.deepEqual(uploaded, ['part2.csv'], 'must never resend already-sent #1/#3');
    assert.equal(second.artifact_states[0].skipped_already_sent, true);
    assert.equal(second.artifact_states[2].skipped_already_sent, true);

    // Lost response after Telegram accept (transport error) -> ambiguous, held on retry.
    const ambUploads = [];
    globalThis.fetch = async (url, init) => {
      const method = String(url).split('/').pop();
      if (method === 'sendDocument') {
        const name = init.body.get('document').name;
        ambUploads.push(name);
        if (name === 'part2.csv') throw new Error('socket hang up after accept');
        return Response.json({ ok: true, result: { message_id: 900 } });
      }
      return Response.json({ ok: true, result: { message_id: 999 } });
    };
    const ambFirst = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fake' },
      replyTarget: 'telegram:123:1',
      idempotencyKey: 'b02-amb',
      taskSummary: '/file amb',
      resultSummary: 'Bundle',
      ok: true,
      provider: 'codex',
      body: { artifacts },
    });
    assert.equal(ambFirst.delivered, false);
    assert.equal(ambFirst.ambiguous, true);
    assert.equal(ambFirst.artifact_states[1].status, 'ambiguous');
    ambUploads.length = 0;
    const ambRetry = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fake' },
      replyTarget: 'telegram:123:1',
      idempotencyKey: 'b02-amb',
      taskSummary: '/file amb',
      resultSummary: 'Bundle',
      ok: true,
      provider: 'codex',
      body: { artifacts, artifact_states: ambFirst.artifact_states },
    });
    assert.equal(ambRetry.delivered, false);
    assert.equal(ambRetry.ambiguous, true);
    assert.deepEqual(ambUploads, [], 'ambiguous part must wait for verification; sent parts skipped');
    rig.db.close();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B04: cloud delivery forwards full 46,334-char English & Arabic redacted report and rejects oversized explicitly', async () => {
  const long = Array.from({ length: 510 }, (_, i) => `Section ${i} ${Array.from({ length: 9 }, (_, j) => `item${i * 10 + j}`).join(' ')}`).join('\n') + '\nEND_OF_REPORT';
  assert.ok(long.length > 46_000);
  const rig = createRig({ AI: { run: async () => ({ response: long }) }, SECRET_TEST_TOKEN: 'SUPER_SECRET_XYZ_123' });
  const decision = { mode: 'research', task: '/research cats', target_agent: 'llm-mesh', reply_target: 'telegram:123456:99', fallback: true, control_mode: 'RUNNING' };
  const origFetch = globalThis.fetch;
  let attachedText = '';
  const methods = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.telegram.org/')) {
      methods.push(String(url).split('/').at(-1));
      if (init.body instanceof FormData && init.body.has('document')) {
        attachedText = await init.body.get('document').text();
      }
      return Response.json({ ok: true, result: { message_id: methods.length } });
    }
    return Response.json({});
  };
  try {
    await rig.doInstance.dispatchEvent('b04-cloud', 'telegram', { task: decision.task }, decision, { executionPlane: 'cloudflare-edge' });
    const answer = await runCloudExecutionForJob({
      env: rig.env,
      state: () => rig.doInstance,
      key: 'b04-cloud',
      decision,
      daemonsConnected: 0,
    });
    assert.ok(answer?.artifacts?.length === 1);
    assert.equal(attachedText.length, long.length, 'attached report must NOT be truncated to 16,000 chars');
    assert.ok(attachedText.includes('END_OF_REPORT'), 'END_OF_REPORT marker must survive in attached file');
    assert.equal(rig.doInstance.jobStatus('b04-cloud')?.status, 'succeeded');

    // Arabic UTF-8 full redaction test
    const arabicLong = `${'تفاصيل التقرير الفني العربي حول المفاعل '.repeat(900)}SUPER_SECRET_XYZ_123\nنهاية_التقرير`;
    const preparedAr = prepareCloudArtifacts({
      deliveryPayload: { ok: true, output: arabicLong },
      task: '/research تقرير عربي',
      secrets: ['SUPER_SECRET_XYZ_123'],
    });
    assert.equal(preparedAr.artifact_status, 'ready');
    const decodedAr = Buffer.from(preparedAr.artifacts[0].base64, 'base64').toString('utf8');
    assert.ok(decodedAr.includes('نهاية_التقرير'));
    assert.ok(!decodedAr.includes('SUPER_SECRET_XYZ_123'), 'secret must be redacted in attachment');
    assert.equal(preparedAr.artifact_manifest[0].bytes, utf8ByteLength(decodedAr));

    // UTF-8 byte-safe split check (Arabic 2 bytes/char)
    const parts = splitUtf8ByBytes('أبجد هوز '.repeat(100), 120);
    assert.ok(parts.length > 1);
    assert.ok(parts.every(p => utf8ByteLength(p) <= 120));
    assert.equal(parts.join(''), 'أبجد هوز '.repeat(100));

    // Oversized explicit rejection (no silent null / silent success)
    const huge = 'x'.repeat(MAX_ARTIFACT_JSON_BYTES * 4 + 100);
    const rejected = prepareCloudArtifacts({
      deliveryPayload: { ok: true, output: huge },
      task: '/research huge report',
    });
    assert.equal(rejected.artifact_status, 'rejected_oversized');
    assert.equal(rejected.artifact_rejection?.status, 'rejected_oversized');
    const deliveryRejected = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fake' },
      replyTarget: 'telegram:123:1',
      idempotencyKey: 'b04-huge',
      taskSummary: '/research huge report',
      resultSummary: 'too big',
      ok: true,
      body: { artifact_rejection: rejected.artifact_rejection },
    });
    assert.equal(deliveryRejected.delivered, false);
    assert.equal(deliveryRejected.error, 'artifact_too_large');
  } finally {
    globalThis.fetch = origFetch;
    rig.db.close();
  }
});

test('B05: winning draft attribution always matches actual returned content across swaps and merge failures', async () => {
  // Case 1: Groq short, Workers AI longer & covers prompt terms
  const r1 = await runTelegramSuperpower({
    prompt: 'Explain the water cycle and evaporation in the sky.',
    env: {
      GROQ_API_KEY: 'fixture',
      AI: { run: async () => ({ response: 'SECOND: Detailed explanation of the water cycle and evaporation across the sky.' }) },
    },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'FIRST: short text.' } }] }),
  });
  assert.ok(r1.output.startsWith('SECOND:'));
  assert.equal(r1.provider, 'workers-ai');
  assert.equal(r1.winner.provider, 'workers-ai');
  assert.equal(r1.model, r1.winner.model);
  assert.equal(r1.participants.length, 2);

  // Case 2: Swap content so Groq matches prompt best and Workers AI is shorter/off-topic
  const r2 = await runTelegramSuperpower({
    prompt: 'Explain the water cycle and evaporation in the sky.',
    env: {
      GROQ_API_KEY: 'fixture',
      AI: { run: async () => ({ response: 'SECOND: unrelated note.' }) },
    },
    fetchImpl: async () => Response.json({ choices: [{ message: { content: 'FIRST: Clear guide to the water cycle and evaporation in the sky.' } }] }),
  });
  assert.ok(r2.output.startsWith('FIRST:'));
  assert.equal(r2.provider, 'groq');
  assert.equal(r2.winner.provider, 'groq');

  // Case 3: Gemini synthesis fails -> fallback winner identity still matches content
  const r3 = await runTelegramSuperpower({
    prompt: 'Explain quantum tunneling simply.',
    env: {
      GEMINI_API_KEY: 'fixture-gem',
      GROQ_API_KEY: 'fixture-groq',
      AI: { run: async () => ({ response: 'WORKERS: Quantum tunneling allows particles to cross energy barriers simply.' }) },
    },
    fetchImpl: async (url) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return new Response('boom', { status: 503 });
      }
      return Response.json({ choices: [{ message: { content: 'GROQ: short.' } }] });
    },
  });
  assert.ok(r3.output.startsWith('WORKERS:'));
  assert.equal(r3.provider, 'workers-ai');
  assert.equal(r3.synthesized, false);
  assert.equal(r3.winner.provider, 'workers-ai');
});

test('B17: unrelated fetched page is never appended as Sources and marks insufficient evidence', async () => {
  const cite = await runTelegramSuperpower({
    prompt: 'Explain this page https://example.com/cats',
    env: { AI: { run: async () => ({ response: 'The capital of France is Paris.' }) } },
    fetchImpl: async () => new Response('<html><title>Cats</title><p>Cats sleep many hours each day. This page is exclusively about cats.</p></html>', {
      headers: { 'content-type': 'text/html' },
    }),
  });
  assert.equal(cite.evidenceStatus, 'insufficient');
  assert.equal(cite.insufficientEvidence, true);
  assert.equal(cite.sources.length, 0);
  assert.equal(cite.citedSources.length, 0);
  assert.equal(cite.visitedSources.length, 1);
  assert.equal(cite.visitedSources[0].url, 'https://example.com/cats');
  assert.equal(cite.visitedSources[0].verified, false);
  assert.ok(!cite.output.includes('Sources:'), 'must not fabricate Sources section for unrelated page');
  assert.ok(!cite.output.includes('https://example.com/cats'), 'unrelated page URL must not appear as evidence');
  assert.match(cite.output, /Insufficient verified evidence/i);

  const verified = verifySupportingSources(
    'According to [S1], cats sleep many hours each day.',
    [{ sourceId: 'S1', title: 'Cats Guide', url: 'https://example.com/cats', origin: 'page', snippet: 'Cats sleep many hours each day.' }],
  );
  assert.equal(verified.citedSources.length, 1);
  assert.equal(verified.citedSources[0].verified, true);
  assert.ok(verified.citedSources[0].supportingSnippet.includes('Cats sleep'));
});

test('B18: AR and EN negation, quote-only, and question utterances never enter file mode', () => {
  const shouldBeNull = [
    'Do not create a file, just explain the idea.',
    "Don't write a file for this.",
    'Never generate a python file automatically.',
    'Without creating a file, summarize the steps.',
    'Explain what "create a file budget.csv" does.',
    'He said "write a file" yesterday.',
    'How do I create a file in Python?',
    'Should I make a csv file?',
    'لا تنشئ ملف، فقط اشرح الفكرة.',
    'لا تكتب ملف جديد.',
    'ماتعملش ملف، فهمني بس.',
    'مش عايز ملف دلوقتي.',
    'بدون إنشاء ملف، اشرح الطريقة.',
    'من غير ملف لو سمحت.',
    'قال لي "اعمل ملف مبيعات.csv"',
    'إزاي أعمل ملف بايثون؟',
    'هل أنشئ ملف لهذا الموضوع؟',
  ];
  for (const input of shouldBeNull) {
    assert.equal(parseFileCreationRequest(input), null, `should NOT enter file mode: ${input}`);
  }

  // Positive controls still work (including Egyptian dialect "اعملي ملف" and Arabic filename)
  assert.equal(parseFileCreationRequest('اعملي ملف مبيعات.csv')?.requestedFilename, 'مبيعات.csv');
  assert.equal(parseFileCreationRequest('اكتب لي ملف ملاحظات.md')?.requestedFilename, 'ملاحظات.md');
  assert.equal(parseFileCreationRequest('create a csv file named sales.csv')?.requestedFilename, 'sales.csv');
  assert.equal(parseFileCreationRequest('/file budget.csv')?.isCommand, true);
});

test('B19: executeOnCloud restricts Superpower fan-out to explicit Telegram origin and respects private mode', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('api.groq.com')) {
      return Response.json({ choices: [{ message: { content: 'Groq single reply.' } }] });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: 'Gemini reply.' }] } }] });
  };
  const env = {
    TELEGRAM_SUPERPOWER_ENABLED: '1',
    GROQ_API_KEY: 'fixture-groq',
    GEMINI_API_KEY: 'fixture-gem',
    AI: { run: async () => { calls.push('workers-ai'); return { response: 'Workers AI reply.' }; } },
  };

  // Non-Telegram caller must NOT trigger Superpower fan-out or web search
  await executeOnCloud({
    env,
    job: { task: '/deep latest fusion research', target_agent: 'llm-mesh', source: 'mcp' },
    fetchImpl,
  });
  assert.ok(!calls.includes('workers-ai'), 'non-Telegram caller must not fan out to Superpower workers-ai');
  assert.ok(!calls.some(u => u.includes('duckduckgo') || u.includes('google_search')), 'non-Telegram caller must not run web search');

  // Private mode refuses fallback to secondary/paid providers when primary fails
  calls.length = 0;
  await assert.rejects(
    () => executeOnCloud({
      env,
      job: { task: 'private internal note', target_agent: 'router', source: 'api', private_mode: true },
      fetchImpl: async (url) => {
        calls.push(String(url));
        return new Response('quota exceeded', { status: 429 });
      },
    }),
  );
  assert.ok(!calls.some(u => u.includes('generativelanguage.googleapis.com')), 'private_mode must not fall back to Gemini');
  assert.ok(!calls.includes('workers-ai'), 'private_mode must not fall back to Workers AI');
});

test('B22: separated latency metrics, non-final progress notices, cancel hint, P95, and single-final guard', async () => {
  const recorded = [];
  await recordTelegramReplyDelivery(
    { recordHopTelemetry: async (...args) => recorded.push(args) },
    'job-22',
    'telegram:123:45',
    { delivered: true, artifacts_sent: 1 },
    'dsh',
    { queueMs: 1200, execMs: 4500, deliveryMs: 350, attempt: 2 },
  );
  const extra = recorded[0][2].extra;
  assert.equal(extra.queue_ms, 1200);
  assert.equal(extra.exec_ms, 4500);
  assert.equal(extra.delivery_ms, 350);
  assert.equal(extra.channel_kind, 'media');
  assert.equal(extra.attempt, 2);

  const progress = buildTelegramProgressNotice({ phase: 'retrying', attempt: 2, maxAttempts: 3, elapsedMs: 12500, jobKey: 'j-1' });
  assert.equal(progress.is_final, false);
  assert.match(progress.text, /\/cancel j-1/);

  const guard = createSingleFinalGuard();
  assert.equal(guard.claimFinal('timeout'), true);
  assert.equal(guard.claimFinal('recovery'), false, 'recovery after timeout must not emit a second final result');
  assert.equal(guard.winner, 'timeout');

  const p = computeLatencyPercentiles([
    { channel_kind: 'text', queue_ms: 100, exec_ms: 500, delivery_ms: 120 },
    { channel_kind: 'text', queue_ms: 200, exec_ms: 900, delivery_ms: 220 },
    { channel_kind: 'media', queue_ms: 300, exec_ms: 1500, delivery_ms: 800 },
    { channel_kind: 'local', queue_ms: 50, exec_ms: 12000, delivery_ms: 400 },
  ]);
  assert.equal(p.text.count, 2);
  assert.equal(p.media.delivery_ms.p95, 800);
  assert.equal(p.local.exec_ms.p95, 12000);
});

test('B25: ephemeral guest mode default and explicit privacy opt-in/disable/export/delete helpers', () => {
  assert.equal(shouldAutoSaveIdentity(null), false);
  assert.equal(shouldAutoSaveIdentity({}), false);
  assert.equal(shouldAutoSaveIdentity({ memory_opt_in: true }), true);
  assert.equal(resolveTelegramPrivacyState(null).ephemeral, true);

  const enWelcome = telegramWelcome({ language_code: 'en' }, 'GuestUser');
  assert.match(enWelcome, /ephemeral guest mode/i);
  assert.match(enWelcome, /NOT saved persistently/i);
  assert.match(enWelcome, /\/memory on/);
  assert.match(enWelcome, /\/mydata export/);
  assert.match(enWelcome, /\/mydata delete/);

  const arFirst = telegramFirstUseNotice({ language_code: 'ar' }, 'خالد');
  assert.match(arFirst, /وضع الضيف المؤقت/);
  assert.match(arFirst, /\/memory on/);
  assert.match(arFirst, /\/mydata delete/);

  assert.match(buildTelegramPrivacyReply({ action: 'disable', arabic: true }), /وضع الضيف المؤقت/);
  assert.match(buildTelegramPrivacyReply({ action: 'export', exportedData: { prefs: [] } }), /prefs/);
  assert.match(buildTelegramPrivacyReply({ action: 'delete', deleted: true }), /deleted/i);
});

test('B27: distinct Arabic Unicode NFC filenames preserved through sanitize, normalize, and FormData upload', async () => {
  const f1 = sanitizeArtifactFilename('تقرير.csv');
  const f2 = sanitizeArtifactFilename('ميزان.csv');
  assert.equal(f1, 'تقرير.csv');
  assert.equal(f2, 'ميزان.csv');
  assert.notEqual(f1, f2);
  assert.equal(extractRequestedFilename('اعملي ملف مبيعات.csv'), 'مبيعات.csv');

  const deduped = normalizeArtifacts([
    { filename: 'تقرير.csv', base64: utf8ToBase64('a') },
    { filename: 'تقرير.csv', base64: utf8ToBase64('b') },
  ]);
  assert.equal(deduped[0].filename, 'تقرير.csv');
  assert.equal(deduped[1].filename, 'تقرير-2.csv');

  const origFetch = globalThis.fetch;
  let uploadedName = '';
  globalThis.fetch = async (_url, init) => {
    uploadedName = init.body.get('document').name;
    return Response.json({ ok: true, result: { message_id: 77 } });
  };
  try {
    await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'fake' }, '123', {
      kind: 'document',
      bytes: new TextEncoder().encode('x,y\n1,2'),
      contentType: 'text/csv',
      filename: 'مبيعات.csv',
    });
    assert.equal(uploadedName, 'مبيعات.csv');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('B28: Arabic punctuation stripped from URLs while preserving balanced parens and Telegram entities', () => {
  assert.deepEqual(extractSafeUrls('اقرأ https://example.com/a، ثم لخصه'), ['https://example.com/a']);
  assert.deepEqual(extractSafeUrls('هل قرأت https://example.com/q؟'), ['https://example.com/q']);
  assert.deepEqual(extractSafeUrls('Read https://example.com/a, then summarize'), ['https://example.com/a']);
  assert.deepEqual(extractSafeUrls('See https://en.wikipedia.org/wiki/Water_(molecule) today.'), ['https://en.wikipedia.org/wiki/Water_(molecule)']);
  assert.deepEqual(extractSafeUrls('Path https://example.com/a,b/c, done'), ['https://example.com/a,b/c']);
  const entityUrls = extractSafeUrls('Check docs here', {
    entities: [{ type: 'text_link', offset: 6, length: 4, url: 'https://developers.cloudflare.com/workers/' }],
  });
  assert.deepEqual(entityUrls, ['https://developers.cloudflare.com/workers/']);
});

test('B29: role- and language-aware help reply and localized Arabic owner-only refusals', () => {
  const ownerEn = buildTelegramHelpReply({ arabic: false, isOwner: true, env: { LOCAL_AGENT_EXEC_ENABLED: '1' } });
  const ownerAr = buildTelegramHelpReply({ arabic: true, isOwner: true, env: {} });
  assert.match(ownerEn, /\/file/);
  assert.match(ownerAr, /\/file/);
  assert.match(ownerAr, /المنفذ المحلي/);

  const guestEn = buildTelegramHelpReply({ arabic: false, isOwner: false });
  const guestAr = buildTelegramHelpReply({ arabic: true, isOwner: false });
  assert.doesNotMatch(guestEn, /\/file|\/agents|\/enable|\/muse/);
  assert.doesNotMatch(guestAr, /\/file|\/agents|\/enable|\/muse/);

  const guestRefusalAr = resolveTelegramCommandPlane('/file budget.csv', { isOwner: false, arabic: true });
  assert.equal(guestRefusalAr.handled, true);
  assert.match(guestRefusalAr.text, /لمالك البوت فقط/);
});

test('B30: multi-line truncation above maxChunks sets truncated metadata, resumeOffset, and visible ellipsis', () => {
  const long = Array.from({ length: 510 }, (_, i) => `Section ${i} ${Array.from({ length: 9 }, (_, j) => `item${i * 10 + j}`).join(' ')}`).join('\n') + '\nEND_OF_REPORT';
  const meta = splitTelegramHtmlWithMeta(long, 3500, 6);
  assert.equal(meta.truncated, true);
  assert.ok(meta.omittedChars > 0);
  assert.ok(meta.resumeOffset > 0);
  assert.equal(meta.chunks.length, 6);
  assert.ok(meta.chunks.at(-1).endsWith('…'), 'final chunk must clearly indicate truncation');

  const chunks = splitTelegramHtml(long, 3500, 6);
  assert.equal(chunks.truncated, true);
  assert.ok(chunks.at(-1).endsWith('…'));

  const rendered = renderTelegramReply(long);
  assert.equal(rendered.truncated, true);
  assert.ok(rendered.omittedChars > 0);
  assert.ok(rendered.plainChunks.at(-1).endsWith('…'));
});
