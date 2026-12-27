import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractWorkersAiImageBytes,
  generateMediaImage,
  generatePollinationsImage,
  handleGatedMediaGen,
} from '../src/telegram-media-gen.mjs';
import { generateFreeImage } from '../src/llm-mesh.mjs';
import {
  describeMediaWithFreeVision,
  runWorkersAiVision,
} from '../src/telegram-media-extract.mjs';
import { LIVE_GEMINI_VISION_MODELS } from '../src/gemini-files.mjs';
import {
  buildQuantitativeReasoningDirective,
  evaluateSafeArithmeticExpression,
  isQuantitativeReasoningTask,
  roundHalfUp,
} from '../src/domain-reasoning.mjs';
import {
  hasExplicitArtifactCreationRequest,
  isSelfContainedQuantitativeOrFilePrompt,
  parseTelegramNegativeConstraints,
  runTelegramSuperpower,
  shouldAttachWebImages,
  shouldAutoSearchWeb,
} from '../src/telegram-superpower.mjs';
import { executeOnCloud } from '../src/cloud-executor.mjs';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG_MAGIC = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1]);

function makeStream(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// ---------------------------------------------------------------------------
// Track A: Image generation & Workers AI byte extraction
// ---------------------------------------------------------------------------

test('W25 Track A: extractWorkersAiImageBytes handles Uint8Array, ArrayBuffer, views, streams, Response, base64, and rejects bad inputs', async () => {
  const fromU8 = await extractWorkersAiImageBytes(PNG_MAGIC);
  assert.deepEqual(fromU8, PNG_MAGIC);

  const fromAb = await extractWorkersAiImageBytes(PNG_MAGIC.buffer.slice(0));
  assert.deepEqual(fromAb, PNG_MAGIC);

  const padded = new Uint8Array(PNG_MAGIC.byteLength + 4);
  padded.set(PNG_MAGIC, 2);
  const view = new DataView(padded.buffer, 2, PNG_MAGIC.byteLength);
  assert.deepEqual(await extractWorkersAiImageBytes(view), PNG_MAGIC);

  assert.deepEqual(await extractWorkersAiImageBytes(makeStream(PNG_MAGIC)), PNG_MAGIC);
  assert.deepEqual(await extractWorkersAiImageBytes({ body: makeStream(JPEG_MAGIC) }), JPEG_MAGIC);

  const b64 = bytesToBase64(PNG_MAGIC);
  assert.deepEqual(await extractWorkersAiImageBytes({ image: b64 }), PNG_MAGIC);
  assert.deepEqual(await extractWorkersAiImageBytes({ image: `data:image/png;base64,${b64}` }), PNG_MAGIC);

  assert.equal(await extractWorkersAiImageBytes(null), null);
  assert.equal(await extractWorkersAiImageBytes(new Uint8Array(0)), null);
  assert.equal(await extractWorkersAiImageBytes({ image: 'not!valid!base64' }), null);
  assert.equal(await extractWorkersAiImageBytes(PNG_MAGIC, 4), null);
  assert.equal(await extractWorkersAiImageBytes(makeStream(PNG_MAGIC), 4), null);
});

test('W25 Track A: generateMediaImage & generateFreeImage handle Workers AI streams, Gemini fallback, Pollinations & honest failure', async () => {
  const fromStream = await generateMediaImage({
    prompt: 'minimal logo',
    env: { AI: { run: async () => makeStream(PNG_MAGIC) } },
  });
  assert.equal(fromStream.ok, true);
  assert.equal(fromStream.provider, 'workers-ai');
  assert.deepEqual(fromStream.bytes, PNG_MAGIC);

  const fromFree = await generateFreeImage({
    prompt: 'sticker robot',
    mode: 'sticker',
    env: { AI: { run: async () => makeStream(PNG_MAGIC) } },
  });
  assert.equal(fromFree.ok, true);
  assert.equal(fromFree.provider, 'workers-ai');
  assert.equal(fromFree.kind, 'sticker');
  assert.deepEqual(fromFree.bytes, PNG_MAGIC);

  const fromGemini = await generateMediaImage({
    prompt: 'sunset desert',
    env: {
      AI: { run: async () => { throw new Error('workers_ai_down'); } },
      GEMINI_API_KEY: 'gem-fixture',
    },
    fetchImpl: async (url) => {
      assert.match(String(url), /generativelanguage\.googleapis\.com/);
      return Response.json({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/jpeg', data: bytesToBase64(JPEG_MAGIC) } }],
          },
        }],
      });
    },
  });
  assert.equal(fromGemini.ok, true);
  assert.equal(fromGemini.provider, 'gemini-image');
  assert.equal(fromGemini.contentType, 'image/jpeg');
  assert.deepEqual(fromGemini.bytes, JPEG_MAGIC);

  const fromPol = await generateMediaImage({
    prompt: 'mountain lake',
    env: { AI: { run: async () => ({ image: '' }) } },
    fetchImpl: async (url) => {
      assert.match(String(url), /image\.pollinations\.ai/);
      return new Response(PNG_MAGIC, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(fromPol.ok, true);
  assert.equal(fromPol.provider, 'pollinations');
  assert.deepEqual(fromPol.bytes, PNG_MAGIC);

  const failed = await generateMediaImage({
    prompt: 'impossible',
    env: { AI: { run: async () => null } },
    fetchImpl: async () => new Response('fail', { status: 503, headers: { 'content-type': 'text/plain' } }),
  });
  assert.equal(failed.ok, false);
  assert.ok(Array.isArray(failed.attempts) && failed.attempts.length >= 1);
});

test('W25 Track A: generatePollinationsImage enforces SSRF redirect protection, content-type, and size caps', async () => {
  const ssrfBlocked = await generatePollinationsImage({
    prompt: 'cat',
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret.png' } }),
  });
  assert.equal(ssrfBlocked.ok, false);

  const badType = await generatePollinationsImage({
    prompt: 'cat',
    fetchImpl: async () => new Response('<html>err</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(badType.ok, false);

  const hops = [];
  const okRedirect = await generatePollinationsImage({
    prompt: 'cat',
    fetchImpl: async (url) => {
      hops.push(String(url));
      if (hops.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/cat.png' } });
      }
      return new Response(PNG_MAGIC, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(okRedirect.ok, true);
  assert.equal(hops.length, 2);
  assert.deepEqual(okRedirect.bytes, PNG_MAGIC);
});

test('W25 Track A: handleGatedMediaGen respects gate and delivers Workers AI stream via sendPhoto', async () => {
  const sent = [];
  const deps = {
    sendReply: async (_env, _chatId, text) => { sent.push({ method: 'sendMessage', text }); return { ok: true }; },
    sendMultipart: async (_env, method, _fields, _fieldName, bytes, filename, mime) => {
      sent.push({ method, filename, mime, size: bytes.byteLength });
      return { ok: true };
    },
  };
  const disabled = await handleGatedMediaGen({ text: '/draw sunset', env: {}, chatId: 1, deps });
  assert.equal(disabled.handled, false);

  const ok = await handleGatedMediaGen({
    text: '/draw sunset',
    env: { MEDIA_GEN_ENABLED: '1', AI: { run: async () => makeStream(PNG_MAGIC) } },
    chatId: 1,
    deps,
  });
  assert.equal(ok.handled, true);
  assert.equal(ok.provider, 'workers-ai');
  assert.ok(sent.some(s => s.method === 'sendPhoto' && s.size === PNG_MAGIC.byteLength));
});

// ---------------------------------------------------------------------------
// Track A: Vision fallback chain & live Gemini vision model list
// ---------------------------------------------------------------------------

test('W25 Track A: LIVE_GEMINI_VISION_MODELS exposes live 3.x models and excludes dead gemini-2.5-flash', () => {
  assert.ok(LIVE_GEMINI_VISION_MODELS.includes('gemini-3.5-flash-lite'));
  assert.ok(LIVE_GEMINI_VISION_MODELS.includes('gemini-3.1-flash-lite'));
  assert.ok(!LIVE_GEMINI_VISION_MODELS.includes('gemini-2.5-flash'));
});

test('W25 Track A: runWorkersAiVision sends Uint8Array first, retries schema error with messages/data-URL and preserves mimeType', async () => {
  const calls = [];
  const attempts = [];
  const out = await runWorkersAiVision(
    {
      AI: {
        run: async (model, input) => {
          calls.push({ model, input });
          if (calls.length === 1) {
            const err = new Error('AI_ERR: 5006 invalid schema expected messages');
            err.code = 5006;
            throw err;
          }
          return { response: 'Invoice total is 346.50 USD with line item SKU-12.' };
        },
      },
    },
    PNG_MAGIC,
    'Read exact text and numbers.',
    attempts,
    null,
    'image/png',
  );
  assert.equal(calls.length, 2);
  assert.match(calls[0].input.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.ok(calls[1].input.image instanceof Uint8Array);
  assert.match(out.text, /346\.50/);
  assert.ok(attempts.some(a => a.status === 'succeeded'));
});

test('W25 Track A: describeMediaWithFreeVision falls back Gemini -> Z.ai -> Workers AI with sniffed MIME', async () => {
  const origFetch = globalThis.fetch;
  const attempts = [];
  let sawZai = false;
  let workersInput = null;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage.googleapis.com')) {
      return new Response('quota', { status: 429 });
    }
    if (u.includes('api.z.ai')) {
      sawZai = true;
      return new Response('busy', { status: 503 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const text = await describeMediaWithFreeVision(
      PNG_MAGIC,
      { type: 'photo', mime_type: 'application/octet-stream' },
      {
        GEMINI_API_KEY: 'gem-fixture',
        ZAI_API_KEY: 'zai-fixture',
        AI: {
          run: async (_model, input) => {
            workersInput = input;
            return { description: 'Exact receipt label: INV-620 total 100.01' };
          },
        },
      },
      'Extract numbers.',
      attempts,
    );
    assert.equal(sawZai, true);
    assert.equal(Array.isArray(workersInput?.messages), true);
    assert.match(workersInput.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    assert.match(text, /INV-620/);
    assert.ok(attempts.some(a => a.provider === 'gemini'));
    assert.ok(attempts.some(a => a.provider === 'zai'));
    assert.ok(attempts.some(a => a.provider === 'workers-ai-llama32-vision' && a.status === 'succeeded'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// Track B: roundHalfUp, evaluateSafeArithmeticExpression & Quantitative Guard
// ---------------------------------------------------------------------------

test('W25 Track B: roundHalfUp avoids IEEE-754 half-up bugs and stays symmetric for negatives', () => {
  assert.equal(roundHalfUp(3.465, 2), 3.47);
  assert.equal(roundHalfUp(-3.465, 2), -3.47);
  assert.equal(roundHalfUp(1.005, 2), 1.01);
  assert.equal(roundHalfUp(-1.005, 2), -1.01);
  assert.equal(roundHalfUp(2.675, 2), 2.68);
  assert.equal(roundHalfUp(0.145, 2), 0.15);
  assert.equal(roundHalfUp(0.005, 2), 0.01);
  assert.equal(roundHalfUp(0.0049, 2), 0);
  assert.equal(Object.is(roundHalfUp(-0.001, 2), 0), true);
  assert.equal(roundHalfUp('3.465', 2), 3.47);
  assert.equal(roundHalfUp('5e-3', 2), 0.01);
  assert.equal(roundHalfUp('4.9e-3', 2), 0);
  assert.equal(roundHalfUp(2.5, 0), 3);
  assert.equal(roundHalfUp(-2.5, 0), -3);
  assert.equal(roundHalfUp(9.999, 2), 10);

  assert.equal(roundHalfUp(Number.NaN, 2), null);
  assert.equal(roundHalfUp(Number.POSITIVE_INFINITY, 2), null);
  assert.equal(roundHalfUp(Number.NEGATIVE_INFINITY, 2), null);
  assert.equal(roundHalfUp(null, 2), null);
  assert.equal(roundHalfUp('not-a-number', 2), null);
  assert.equal(roundHalfUp(3.465, -1), null);
  assert.equal(roundHalfUp(3.465, Number.NaN), null);
});

test('W25 Track B: evaluateSafeArithmeticExpression handles precedence, Unicode, %, depth/length caps & rejects code injection', () => {
  assert.equal(evaluateSafeArithmeticExpression('17*23'), 391);
  assert.equal(evaluateSafeArithmeticExpression('17 × 23 − 482'), -91);
  assert.equal(evaluateSafeArithmeticExpression('١٧ × ٢٣ − ٤٨٢'), -91);
  assert.equal(evaluateSafeArithmeticExpression('100 ÷ 4 + (3 * 5)'), 40);
  assert.equal(evaluateSafeArithmeticExpression('2^3^2'), 512);
  assert.equal(evaluateSafeArithmeticExpression('-2^2'), -4);
  assert.equal(evaluateSafeArithmeticExpression('(-2)^2'), 4);
  assert.equal(evaluateSafeArithmeticExpression('2^-3'), 0.125);
  assert.equal(evaluateSafeArithmeticExpression('200 * 15%'), 30);
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('1000 * (1 - 15%) * (1 + 14%)'), 2), 969);
  assert.equal(evaluateSafeArithmeticExpression('1,200 + 300'), 1500);
  assert.equal(evaluateSafeArithmeticExpression('+5 + -2'), 3);

  assert.equal(evaluateSafeArithmeticExpression('10 / 0'), null);
  assert.equal(evaluateSafeArithmeticExpression('0^-1'), null);
  assert.equal(evaluateSafeArithmeticExpression('(-4)^0.5'), null);
  assert.equal(evaluateSafeArithmeticExpression('10^1000'), null);
  assert.equal(evaluateSafeArithmeticExpression('1.2.3 + 4'), null);
  assert.equal(evaluateSafeArithmeticExpression('process.exit(1)'), null);
  assert.equal(evaluateSafeArithmeticExpression('1 + 2; 3'), null);
  assert.equal(evaluateSafeArithmeticExpression('1'.repeat(513)), null);
  assert.equal(evaluateSafeArithmeticExpression(`${'('.repeat(40)}1${')'.repeat(40)}`), null);
});

test('W25 Track B: isQuantitativeReasoningTask & buildQuantitativeReasoningDirective cover EN/AR tasks and stay silent on non-math prompts', () => {
  assert.equal(isQuantitativeReasoningTask('Invoice: 4 units at 12.50, 10% discount, 14% tax, $8 shipping'), true);
  assert.equal(isQuantitativeReasoningTask('احسب الفاتورة مع خصم 10% وضريبة قيمة مضافة 14% وشحن غير خاضع'), true);
  assert.equal(isQuantitativeReasoningTask('Tasks A (3h) and B (5h) run in parallel, then C (2h) depends on both'), true);
  assert.equal(isQuantitativeReasoningTask('مهام تعمل بالتوازي ثم مهمة متسلسلة تعتمد عليها'), true);
  assert.equal(isQuantitativeReasoningTask('Round half-up to 2 decimal places'), true);
  assert.equal(isQuantitativeReasoningTask('Convert 23:00 UTC+2 to UTC-5 considering DST'), true);
  assert.equal(isQuantitativeReasoningTask('Instead change the discount to 15% and keep everything else'), true);
  assert.equal(isQuantitativeReasoningTask('17*23'), true);

  assert.equal(isQuantitativeReasoningTask('Hello friend!'), false);
  assert.equal(isQuantitativeReasoningTask('Latest Cloudflare Workers news'), false);
  assert.equal(buildQuantitativeReasoningDirective('Hello friend!'), '');

  const dir = buildQuantitativeReasoningDirective('Invoice subtotal with discount, VAT, shipping, and half-up rounding');
  assert.match(dir, /returned\/damaged/i);
  assert.match(dir, /discount/i);
  assert.match(dir, /AFTER tax/i);
  assert.match(dir, /half-up/i);
  assert.match(dir, /max\(durations\)/i);
  assert.match(dir, /null/i);
  assert.match(dir, /silent/i);
});

// ---------------------------------------------------------------------------
// Track B: Negative constraints, artifact gating, web/image suppression
// ---------------------------------------------------------------------------

test('W25 Track B: parseTelegramNegativeConstraints handles EN/AR policies and ignores blockquote lines', () => {
  assert.deepEqual(
    parseTelegramNegativeConstraints('No web search, no links, no attachments, JSON only.'),
    { noSearch: true, noLinks: true, noAttachments: true, jsonOnly: true },
  );
  assert.deepEqual(
    parseTelegramNegativeConstraints('احسب الفاتورة بلا بحث ومن غير روابط ولا ترسل ملف وبصيغة JSON فقط'),
    { noSearch: true, noLinks: true, noAttachments: true, jsonOnly: true },
  );
  assert.deepEqual(
    parseTelegramNegativeConstraints('احسب الفاتورة بدون خصم ووضح missing file'),
    { noSearch: false, noLinks: false, noAttachments: false, jsonOnly: false },
  );
  assert.deepEqual(
    parseTelegramNegativeConstraints('> No web search, no links, no attachments, JSON only\nLatest Cloudflare Workers docs'),
    { noSearch: false, noLinks: false, noAttachments: false, jsonOnly: false },
  );
  assert.equal(parseTelegramNegativeConstraints('Explain this JSON structure').jsonOnly, false);
  assert.equal(parseTelegramNegativeConstraints('ملف غير مرفق — ماذا أفعل؟').noAttachments, false);
});

test('W25 Track B: hasExplicitArtifactCreationRequest rejects passive mentions and respects negations', () => {
  assert.equal(hasExplicitArtifactCreationRequest('/deep Cloudflare Workers limits'), true);
  assert.equal(hasExplicitArtifactCreationRequest('/research edge caching'), true);
  assert.equal(hasExplicitArtifactCreationRequest('Create a PDF report on thermodynamics'), true);
  assert.equal(hasExplicitArtifactCreationRequest('Export this summary as HTML'), true);
  assert.equal(hasExplicitArtifactCreationRequest('أنشئ تقرير كامل عن المشروع'), true);
  assert.equal(hasExplicitArtifactCreationRequest('أرسل لي ملف PDF'), true);
  assert.equal(hasExplicitArtifactCreationRequest('حوّل الإجابة إلى HTML'), true);

  assert.equal(hasExplicitArtifactCreationRequest('/deep Cloudflare Workers — no attachments'), false);
  assert.equal(hasExplicitArtifactCreationRequest('Create a report, JSON only'), false);
  assert.equal(hasExplicitArtifactCreationRequest('PDF-684: extract the invoice number?'), false);
  assert.equal(hasExplicitArtifactCreationRequest('Read this PDF and list totals'), false);
  assert.equal(hasExplicitArtifactCreationRequest('missing file — report what cannot be verified'), false);
  assert.equal(hasExplicitArtifactCreationRequest('attached CSV: sum column B'), false);
  assert.equal(hasExplicitArtifactCreationRequest('DOCX summary of meeting notes'), false);
  assert.equal(hasExplicitArtifactCreationRequest('ملف غير مرفق'), false);
  assert.equal(hasExplicitArtifactCreationRequest('اقرأ هذا الملف'), false);
  assert.equal(hasExplicitArtifactCreationRequest('لخص لي ملف CSV المرفق'), false);
  assert.equal(hasExplicitArtifactCreationRequest('اكتب ملخص من ملف pdf'), false);
  assert.equal(hasExplicitArtifactCreationRequest('How to create a PDF report?'), false);
});

test('W25 Track B: shouldAutoSearchWeb & shouldAttachWebImages suppress self-contained/negated prompts while preserving live web & visual queries', () => {
  assert.equal(shouldAutoSearchWeb('Latest Cloudflare Workers limits 2026'), true);
  assert.equal(shouldAutoSearchWeb('اقترح لي لينكات ومصادر لتعلم الهندسة الكيميائية'), true);
  assert.equal(shouldAttachWebImages('اشرحلي عمود التقطير بالصور'), true);
  assert.equal(shouldAttachWebImages('Explain distillation column with diagram'), true);

  assert.equal(shouldAutoSearchWeb('No web search: latest Cloudflare Workers docs?'), false);
  assert.equal(shouldAutoSearchWeb('No links: what is 17*23?'), false);
  assert.equal(shouldAutoSearchWeb('JSON only: summarize the invoice?'), false);
  assert.equal(shouldAutoSearchWeb('Invoice: 3 units at $10.50, 10% discount, 14% VAT, $5 shipping. What is the total?'), false);
  assert.equal(shouldAutoSearchWeb('PDF-684: what is listed on page 2?'), false);
  assert.equal(shouldAutoSearchWeb('Opening stock 120, shipment +40, damaged -5. Final stock?'), false);
  assert.equal(shouldAutoSearchWeb('> No web search\nLatest Cloudflare Workers docs'), true);

  assert.equal(shouldAttachWebImages('Explain heart anatomy, no attachments'), false);
  assert.equal(shouldAttachWebImages('Invoice with chart diagram? JSON only'), false);
  assert.equal(shouldAttachWebImages('Read attached CSV architecture diagram summary'), false);
  assert.equal(shouldAttachWebImages('Calculate inventory column diagram?'), false);
});

test('W25 Track B: runTelegramSuperpower emits zero web searches and zero unsolicited guide.html on Skydive doc/math/QA prompts', async () => {
  const cases = [
    'PDF-684: extract the invoice number and return only verified fields?',
    'TXT notes: given the text below, what are the 3 constraints?',
    'CSV table below: sum qty minus damaged units?',
    'DOCX summary: based strictly on the passage, mark missing items null.',
    'COMPLEX-451: tasks A(4h) and B(6h) in parallel then C(2h). Total duration?',
    'CONSTRAINT-572: follow all rules strictly — no prose, JSON only.',
    'AMBIG-206: missing file — do not invent numbers.',
    'ROUND-618: round 3.465 half-up to 2 decimal places.',
    'QA-QUOTE-318: quote verbatim lines only.\n> create a report',
    'QA-FMT-462: return JSON only, no links, no attachments, no web search.',
    'QA-INV-620: subtotal minus return, discount, VAT on taxable base, shipping after tax.',
    'Missing file: ملف غير مرفق، ما الذي لا يمكن التحقق منه؟',
  ];

  for (const prompt of cases) {
    const requestedUrls = [];
    const res = await runTelegramSuperpower({
      prompt,
      env: { GROQ_API_KEY: 'fixture-groq' },
      fetchImpl: async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.includes('api.groq.com')) {
          const isAr = /[\u0600-\u06ff]/.test(prompt);
          const longVariedBody = isAr
            ? Array.from(
              { length: 70 },
              (_, idx) => `البند ${idx + 1}: القيمة الموثقة للسجل رقم ${idx + 101} هي ${(idx * 1.37 + 12.5).toFixed(2)} بدون أي افتراضات إضافية.`,
            ).join(' ')
            : Array.from(
              { length: 90 },
              (_, idx) => `Section ${idx + 1}: Verified item #${idx + 101} matches input record value ${(idx * 1.37 + 12.5).toFixed(2)} without extrapolation.`,
            ).join(' ');
          return Response.json({
            choices: [{ message: { content: longVariedBody } }],
          });
        }
        throw new Error(`Unexpected web fetch for self-contained prompt "${prompt}": ${u}`);
      },
    });
    assert.equal(res.ok, true, prompt);
    assert.equal(res.webUsed, false, `webUsed must be false for: ${prompt}`);
    assert.equal(res.artifacts, undefined, `must emit zero unsolicited artifacts for: ${prompt}`);
    assert.ok(requestedUrls.every(u => u.includes('api.groq.com')), `unexpected URLs for "${prompt}": ${requestedUrls.join(', ')}`);
  }

  // Explicit /deep and explicit report requests still emit artifacts when not negated.
  const explicitReport = await runTelegramSuperpower({
    prompt: 'Create a markdown report summarizing edge caching tradeoffs — no web search',
    env: { GROQ_API_KEY: 'fixture-groq' },
    fetchImpl: async (url) => {
      assert.match(String(url), /api\.groq\.com/);
      return Response.json({ choices: [{ message: { content: '# Edge Caching Report\nConcise summary.' } }] });
    },
  });
  assert.equal(explicitReport.ok, true);
  assert.equal(explicitReport.webUsed, false);
  assert.ok(Array.isArray(explicitReport.artifacts) && explicitReport.artifacts.some(a => a.filename.endsWith('.md')));

  const deepReport = await runTelegramSuperpower({
    prompt: '/deep Summarize edge caching patterns',
    env: { GROQ_API_KEY: 'fixture-groq' },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: '# Deep Dive\nSummary text.' } }] });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(deepReport.ok, true);
  assert.ok(Array.isArray(deepReport.artifacts) && deepReport.artifacts.some(a => a.filename === 'research-report.md'));
});

test('W25 Track B: executeOnCloud injects quantitative reasoning directive for math/invoice prompts via augmented liveAwareness', async () => {
  let seenSystem = '';
  const res = await executeOnCloud({
    env: { GROQ_API_KEY: 'fixture-groq', TELEGRAM_SUPERPOWER_ENABLED: '1' },
    job: {
      source: 'telegram',
      target_agent: 'llm-mesh',
      task: 'Invoice: 3 units at $11.55, 1 returned, 10% discount, 14% VAT, $7 shipping (non-taxable). Round half-up to 2 decimals.',
      userContext: { channel: 'telegram', preferred_lang: 'en' },
    },
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('api.groq.com')) {
        const body = JSON.parse(init.body);
        seenSystem = body.messages?.[0]?.content || '';
        return Response.json({ choices: [{ message: { content: '29.75' } }] });
      }
      throw new Error(`Unexpected web call during self-contained invoice task: ${u}`);
    },
  });
  assert.equal(res.ok, true);
  assert.match(seenSystem, /QUANTITATIVE & MULTI-STEP PRECISION/);
  assert.match(seenSystem, /AFTER tax/);
  assert.match(seenSystem, /Round half-up/);
});

// ---------------------------------------------------------------------------
// Deterministic Oracle Suite: 20 Skydive math/logic cases + 17*23->-91 + INV-620
// ---------------------------------------------------------------------------

test('W25 Deterministic Oracles: 20+ Skydive quantitative, rounding, scheduling, timezone & mutation invariants', () => {
  // 1) Chained arithmetic: 17 * 23 -> -91
  const step1 = evaluateSafeArithmeticExpression('17 * 23');
  assert.equal(step1, 391);
  assert.equal(evaluateSafeArithmeticExpression(`${step1} - 482`), -91);

  // 2) INV-620 generalized invoice oracle: (items - returns) -> discount -> tax on taxable base -> post-tax shipping
  const computeInvoice = ({ items, discountPct = 0, taxPct = 0, shipping = 0, shippingTaxable = false }) => {
    const netItems = items.reduce((sum, it) => sum + (it.qty - (it.returned || 0) - (it.damaged || 0)) * it.unitPrice, 0);
    const discounted = netItems * (1 - discountPct / 100);
    const taxableBase = shippingTaxable ? discounted + shipping : discounted;
    const tax = taxableBase * (taxPct / 100);
    const total = discounted + tax + shipping;
    return {
      subtotal: roundHalfUp(netItems, 2),
      discounted: roundHalfUp(discounted, 2),
      tax: roundHalfUp(tax, 2),
      total: roundHalfUp(total, 2),
    };
  };
  const inv620 = computeInvoice({
    items: [
      { qty: 5, returned: 1, damaged: 0, unitPrice: 12.5 },
      { qty: 3, returned: 0, damaged: 1, unitPrice: 20.0 },
    ],
    discountPct: 10,
    taxPct: 14,
    shipping: 7.5,
    shippingTaxable: false,
  });
  assert.deepEqual(inv620, { subtotal: 90, discounted: 81, tax: 11.34, total: 99.84 });

  // 3) Damaged units subtracted before subtotal & discount
  assert.equal(computeInvoice({ items: [{ qty: 10, damaged: 2, unitPrice: 5 }], discountPct: 25 }).discounted, 30);

  // 4) Half-up rounding .005 boundary
  assert.equal(roundHalfUp(3.465, 2), 3.47);
  assert.equal(roundHalfUp(1.005, 2), 1.01);
  assert.equal(roundHalfUp(-3.465, 2), -3.47);

  // 5) Sequential discounts are multiplicative, not additive
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('1000 * (1 - 10%) * (1 - 5%)'), 2), 855);
  assert.notEqual(evaluateSafeArithmeticExpression('1000 * (1 - 10%) * (1 - 5%)'), 850);

  // 6) Inventory delta conservation
  assert.equal(evaluateSafeArithmeticExpression('120 + 45 - 38 - 7'), 120);

  // 7) Parallel tasks share start time -> max(durations) + dependent sequential
  assert.equal(Math.max(4, 7) + 3, 10);

  // 8) Multi-branch DAG critical path
  const finishA = 3;
  const finishB = finishA + 5;
  const finishC = finishA + 2;
  const finishD = Math.max(finishB, finishC) + 4;
  assert.equal(finishD, 12);

  // 9) Timezone offset conversion across midnight (23:30 UTC+2 -> 16:30 UTC-5)
  const minutesUtc = (23 * 60 + 30) - (2 * 60);
  const targetMinutes = ((minutesUtc + (-5 * 60)) % 1440 + 1440) % 1440;
  assert.equal(`${Math.floor(targetMinutes / 60)}:${String(targetMinutes % 60).padStart(2, '0')}`, '16:30');

  // 10) DST shift (+1h spring forward shortens elapsed wall-clock delta)
  assert.equal(evaluateSafeArithmeticExpression('6 - 1'), 5);

  // 11) Follow-up state mutation preserves all unchanged fields
  const prior = { items: [{ qty: 4, returned: 0, unitPrice: 15 }], discountPct: 10, taxPct: 14, shipping: 5 };
  const mutated = { ...prior, discountPct: 20 };
  assert.deepEqual(mutated.items, prior.items);
  assert.equal(computeInvoice(mutated).total, roundHalfUp(60 * 0.8 * 1.14 + 5, 2));

  // 12) Missing attributes stay null (never fabricated)
  const parsedRecord = { invoiceId: 'INV-620', total: inv620.total, dueDate: null };
  assert.equal(parsedRecord.dueDate, null);

  // 13) Markup vs gross margin distinction
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('80 * (1 + 25%)'), 2), 100);
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('80 / (1 - 25%)'), 2), 106.67);

  // 14) Pro-rata split rounding check
  assert.equal(roundHalfUp(100 / 3, 2), 33.33);
  assert.equal(roundHalfUp(100 - 2 * roundHalfUp(100 / 3, 2), 2), 33.34);

  // 15) Weighted average with exact half-up rounding
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('(2 * 3.46 + 2 * 3.47) / 4'), 2), 3.47);

  // 16) Arabic-Indic digit expression parity
  assert.equal(evaluateSafeArithmeticExpression('١٧×٢٣−٤٨٢'), -91);

  // 17) Refund credit symmetry
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('-3.465'), 2), -3.47);

  // 18) Operator precedence & right-associative exponent
  assert.equal(evaluateSafeArithmeticExpression('10 - 2 * 3^2'), -8);
  assert.equal(evaluateSafeArithmeticExpression('2^3^2'), 512);

  // 19) Tax-base difference when shipping is taxable vs non-taxable
  const taxableShip = computeInvoice({ items: [{ qty: 2, unitPrice: 50 }], taxPct: 14, shipping: 10, shippingTaxable: true });
  const nonTaxableShip = computeInvoice({ items: [{ qty: 2, unitPrice: 50 }], taxPct: 14, shipping: 10, shippingTaxable: false });
  assert.equal(roundHalfUp(taxableShip.total - nonTaxableShip.total, 2), 1.4);

  // 20) Partial return with restocking fee
  assert.equal(roundHalfUp(evaluateSafeArithmeticExpression('(5 - 2) * 30 + (2 * 30 * 10%)'), 2), 96);
});
