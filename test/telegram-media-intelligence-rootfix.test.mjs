import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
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
const { processTelegramMediaBytes, buildTelegramMediaExtractionPrompt, sniffTelegramMediaMime } = await import('../src/ingress.mjs');
const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
const { classifyTaskRoute } = await import('../src/llm-mesh.mjs');

async function withFetch(impl, fn) {
  const original = globalThis.fetch; globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}
const geminiReply = text => Response.json({ candidates: [{ content: { parts: [{ text }] } }] });

test('image: Gemini OCR first, weak LLaVA cannot shadow exact numbers', async () => {
  let llavaCalls = 0; let prompt = '';
  const out = await withFetch(async (url, init) => {
    assert.match(String(url), /generativelanguage/);
    prompt = JSON.parse(init.body).contents[0].parts[0].text;
    return geminiReply('Actual Cost: 1,234.56 EGP; Budget: 2,000 EGP; Alert threshold: 80%.');
  }, () => processTelegramMediaBytes(
    { type: 'photo', mime_type: 'image/jpeg' }, new Uint8Array([0xff,0xd8,0xff,1]),
    { GEMINI_API_KEY: 'fixture', AI: { run: async () => { llavaCalls++; return { description: 'a dashboard' }; } } },
    'اقرأ الأرقام', { language_code: 'ar' }));
  assert.match(out.image_description, /1,234\.56/);
  assert.equal(llavaCalls, 0);
  assert.match(prompt, /الأرقام/);
  assert.deepEqual(out.media_understanding_attempts, [{ provider: 'gemini', status: 'succeeded' }]);
});

test('video/document: sniffed MIME routes octet-stream PDF and MP4 to Gemini extraction', async () => {
  assert.equal(sniffTelegramMediaMime(new TextEncoder().encode('%PDF-1.7')), 'application/pdf');
  assert.equal(sniffTelegramMediaMime(new Uint8Array([0,0,0,24,...new TextEncoder().encode('ftypisom')])), 'video/mp4');
  const seen = [];
  await withFetch(async (url, init) => {
    const body = JSON.parse(init.body); seen.push(body.contents[0].parts[1].inlineData.mimeType);
    return geminiReply('Invoice total 42.50 USD, due 2026-12-20, account label Billing.');
  }, async () => {
    const pdf = await processTelegramMediaBytes(
      { type: 'document', file_name: 'x.bin', mime_type: 'application/octet-stream' },
      new TextEncoder().encode('%PDF-1.7 fixture'), { GEMINI_API_KEY: 'fixture' }, 'لخص الفاتورة', { language_code: 'ar' });
    assert.match(pdf.document_excerpt, /42\.50/);
    const video = await processTelegramMediaBytes(
      { type: 'video', mime_type: 'application/octet-stream' },
      new Uint8Array([0,0,0,24,...new TextEncoder().encode('ftypisom'),1]),
      { GEMINI_API_KEY: 'fixture' }, 'ماذا حدث؟', { language_code: 'ar' });
    assert.match(video.image_description, /42\.50/);
  });
  assert.deepEqual(seen, ['application/pdf', 'video/mp4']);
});

test('audio: Groq first with voice.ogg filename and Arabic language, Workers only fallback', async () => {
  let workersCalls = 0; let filename = ''; let language = '';
  const out = await withFetch(async (url, init) => {
    assert.match(String(url), /groq/);
    filename = init.body.get('file').name; language = init.body.get('language');
    return Response.json({ text: 'راجع صورة الفاتورة وقول الرقم النهائي' });
  }, () => processTelegramMediaBytes(
    { type: 'voice', mime_type: 'audio/ogg' }, new TextEncoder().encode('OggSfixture'),
    { GROQ_API_KEY: 'fixture', AI: { run: async () => { workersCalls++; return { text: 'weak' }; } } },
    null, { language_code: 'ar' }));
  assert.equal(filename, 'voice.ogg'); assert.equal(language, 'ar');
  assert.match(out.transcript, /الفاتورة/); assert.equal(workersCalls, 0);
});

test('text Arabic: context system/history deduped and Gemini-first route', async () => {
  const messages = await buildEnrichedCloudMessages({
    task: 'وكام الرقم النهائي؟', source: 'telegram', reply_target: 'telegram:1:2',
    userContext: { recent_turns: [
      { role: 'user', content: 'دي صورة الفاتورة' },
      { role: 'assistant', content: 'الإجمالي 42.50 دولار' },
      { role: 'user', content: 'وكام الرقم النهائي؟' },
    ] },
  });
  assert.match(messages[0].content, /Egyptian Arabic/);
  assert.equal(messages.filter(m => m.content === 'وكام الرقم النهائي؟').length, 1);
  assert.equal(classifyTaskRoute('البوت مش شغال في الصور').taskClass, 'coding');
  assert.equal(classifyTaskRoute('اشرح لي الموضوع ده').providers[0], 'gemini');
  assert.match(buildTelegramMediaExtractionPrompt({ type: 'photo' }, 'اقرأها', { language_code: 'ar' }), /لا تخترع/);
  // P0: text payload is not media; plain compare is not a council.
  assert.equal(classifyTaskRoute({ task: 'قارن بين موبايلين' }, { type: 'text' }).taskClass, 'fast');
  assert.equal(classifyTaskRoute({ task: 'قارن مع المصادر' }, { type: 'text' }).taskClass, 'research');
  assert.equal(classifyTaskRoute({ task: 'اشرح الصورة' }, { type: 'photo', file_id: 'x' }).taskClass, 'multimodal');
  assert.equal(classifyTaskRoute('احسب احتمال نجاح التجربة').taskClass, 'reasoning');
  assert.equal(classifyTaskRoute('اكتب داله بايثون').taskClass, 'coding');
});

test('audit P0: ZAI array content parsed, PDF-as-txt sniffed, Gemini size cliff honest', async () => {
  const zai = await withFetch(async () => Response.json({ choices: [{ message: { content: [{ type: 'text', text: 'Total 99.00 EGP, label Rent, date 2026-12-01, threshold 75%.' }] } }] }),
    () => processTelegramMediaBytes({ type: 'photo', mime_type: 'image/png' },
      new Uint8Array([0x89,0x50,0x4e,0x47,1,2]), { ZAI_API_KEY: 'fixture' }, 'اقرأ', { language_code: 'ar' }));
  assert.match(zai.image_description, /99\.00/);
  assert.doesNotMatch(zai.image_description, /object Object/);
  const pdf = await withFetch(async () => geminiReply('Invoice total 42.50 USD, due 2026-12-20.'),
    () => processTelegramMediaBytes({ type: 'document', file_name: 'x.txt', mime_type: 'text/plain' },
      new TextEncoder().encode('%PDF-1.7 fixture'), { GEMINI_API_KEY: 'fixture' }, 'لخص', { language_code: 'ar' }));
  assert.match(pdf.document_excerpt, /42\.50/);
  const big = await processTelegramMediaBytes({ type: 'video', mime_type: 'video/mp4' },
    new Uint8Array(15 * 1024 * 1024), { GEMINI_API_KEY: 'fixture' }, 'لخص', { language_code: 'ar' });
  assert.equal(big.media_unreadable, true);
  assert.ok(big.media_understanding_attempts.some(a => a.reason === 'provider_too_large'));
});
