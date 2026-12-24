import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  detectRasterImageMagic,
  isEligibleImageCandidate,
  parseArxivAtomXml,
  parseDuckDuckGoHtmlLite,
  runIsolatedWebSearch,
  searchVerifiedWebImages,
} from '../src/telegram-web-research.mjs';
import {
  extractOgImageFromHtml,
  extractTelegramUrlExcerpts,
  extractTelegramUrls,
  inspectSpecializedUrl,
} from '../src/telegram-url-inspector.mjs';
import {
  runTelegramSuperpower,
  shouldAttachWebImages,
  shouldAutoSearchWeb,
} from '../src/telegram-superpower.mjs';

test('W18-B: telegram-web-research has zero dead gemini-2.5-flash references', () => {
  const src = fs.readFileSync(new URL('../src/telegram-web-research.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('gemini-2.5-flash'), false);
  assert.match(src, /gemini-3\.5-flash-lite/);
  assert.match(src, /gemini-3\.1-flash-lite/);
});

test('W18-B: parseDuckDuckGoHtmlLite parses top 5 public URLs and drops private SSRF uddg targets', () => {
  const html = `
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone">First Result</a>
    <div class="result__snippet">Snippet one</div>
    <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%2Fadmin">Evil Local</a>
    <div class="result__snippet">Must drop</div>
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Ftwo">Second Result</a>
    <div class="result__snippet">Snippet two</div>
    <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone">Duplicate First</a>
    <div class="result__snippet">Dup</div>
  `;
  const results = parseDuckDuckGoHtmlLite(html, 5);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://example.com/one');
  assert.equal(results[1].url, 'https://example.org/two');
  assert.ok(!results.some(r => r.url.includes('127.0.0.1')));
});

test('W18-B: parseArxivAtomXml extracts bounded papers', () => {
  const xml = `<feed>
    <entry><title>Attention Is All You Need</title><id>https://arxiv.org/abs/1706.03762</id><summary>Transformer architecture.</summary></entry>
    <entry><title>Second Paper</title><id>https://arxiv.org/abs/2401.00001</id><summary>Example summary.</summary></entry>
  </feed>`;
  const items = parseArxivAtomXml(xml, 3);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://arxiv.org/abs/1706.03762');
});

test('W18-B: runIsolatedWebSearch uses multi-engine keyless search (DDG HTML Lite + Wikipedia AR/EN) & preserves Instant JSON fallback', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('html.duckduckgo.com')) {
      return new Response('<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide">Distillation Guide</a><div class="result__snippet">Chemical process guide</div>', { status: 200 });
    }
    if (u.includes('en.wikipedia.org/w/api.php')) {
      return Response.json({
        query: {
          pages: {
            '1': { title: 'Distillation', fullurl: 'https://en.wikipedia.org/wiki/Distillation', extract: 'Separation method.', thumbnail: { source: 'https://upload.wikimedia.org/distill.jpg', width: 800, height: 600 } },
          },
        },
      });
    }
    return new Response('{}', { status: 404 });
  };
  const res = await runIsolatedWebSearch('distillation column', {}, { fetchImpl });
  assert.equal(res.ok, true);
  assert.ok(res.sources.some(s => s.url === 'https://docs.example.com/guide'));
  assert.ok(res.sources.some(s => s.url === 'https://en.wikipedia.org/wiki/Distillation'));
  assert.ok(Array.isArray(res.images) && res.images.length >= 1);
  assert.ok(seen.some(u => u.includes('html.duckduckgo.com')));
});

test('W18-B: detectRasterImageMagic, isEligibleImageCandidate & searchVerifiedWebImages validate bytes and reject SVG/tiny', async () => {
  const jpegBytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

  assert.equal(detectRasterImageMagic(jpegBytes)?.mimeType, 'image/jpeg');
  assert.equal(detectRasterImageMagic(pngBytes)?.mimeType, 'image/png');
  assert.equal(detectRasterImageMagic(webpBytes)?.mimeType, 'image/webp');
  assert.equal(detectRasterImageMagic(svgBytes), null);

  assert.equal(isEligibleImageCandidate({ url: 'https://upload.wikimedia.org/a.svg', mimeType: 'image/svg+xml' }), false);
  assert.equal(isEligibleImageCandidate({ url: 'https://upload.wikimedia.org/tiny.jpg', width: 64, height: 64 }), false);
  assert.equal(isEligibleImageCandidate({ url: 'http://127.0.0.1/evil.jpg', width: 800, height: 600 }), false);
  assert.ok(isEligibleImageCandidate({ url: 'https://upload.wikimedia.org/ok.jpg', width: 800, height: 600 }));

  const imgs = await searchVerifiedWebImages('distillation column', {
    visitedImages: [
      { url: 'https://upload.wikimedia.org/ok.jpg', title: 'Column', sourceUrl: 'https://en.wikipedia.org/wiki/Distillation' },
      { url: 'https://upload.wikimedia.org/fake.jpg', title: 'BadSVG', sourceUrl: 'https://example.com' },
    ],
    maxImages: 2,
    fetchImpl: async (url) => {
      if (String(url).includes('ok.jpg')) return new Response(jpegBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      if (String(url).includes('fake.jpg')) return new Response(svgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      return Response.json({ query: { pages: {} } });
    },
  });
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].mimeType, 'image/jpeg');
});

test('W18-B: shouldAutoSearchWeb and shouldAttachWebImages distinguish greetings/exact vs educational/image queries', () => {
  assert.equal(shouldAutoSearchWeb('مرحبا'), false);
  assert.equal(shouldAutoSearchWeb('2 + 2'), false);
  assert.equal(shouldAutoSearchWeb('كود فقط لطباعة hello', { depthMode: 'exact' }), false);
  assert.equal(shouldAutoSearchWeb('Latest Cloudflare Workers limits 2026'), true);
  assert.equal(shouldAutoSearchWeb('اقترح لي لينكات ومصادر لتعلم الهندسة الكيميائية'), true);

  assert.equal(shouldAttachWebImages('مرحبا'), false);
  assert.equal(shouldAttachWebImages('diagram of a distillation column', { depthMode: 'exact' }), false);
  assert.equal(shouldAttachWebImages('اشرحلي عمود التقطير بالصور'), true);
  assert.equal(shouldAttachWebImages('Explain distillation column with diagram'), true);
});

test('W18-B: telegram-url-inspector enforces N137 guest gate, http refusal, GitHub API & YouTube oEmbed', async () => {
  assert.deepEqual(extractTelegramUrls('Visit https://example.com/a.'), ['https://example.com/a']);
  const og = extractOgImageFromHtml('<meta property="og:image" content="https://cdn.example.com/pic.jpg">', 'https://example.com');
  assert.equal(og, 'https://cdn.example.com/pic.jpg');

  const guestBlocked = await extractTelegramUrlExcerpts('https://example.com', {}, false);
  assert.deepEqual(guestBlocked, []);

  const badHttp = await extractTelegramUrlExcerpts('http://example.com/doc', {}, true, [], null, null, { fetchSafeUrlContent: async () => ({ ok: true, text: 'nope' }) });
  assert.equal(badHttp[0].ok, false);
  assert.match(badHttp[0].text, /insecure_http/);

  const tgFileBlocked = await extractTelegramUrlExcerpts('https://api.telegram.org/file/bot123/secret.pdf', {}, true);
  assert.match(tgFileBlocked[0].text, /blocked_telegram_file_url/);

  const gh = await inspectSpecializedUrl('https://github.com/khaledwalid164-dev/AI-Agent-Bridge', {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/readme')) return new Response('# AI-Agent-Bridge\nLive bridge.', { status: 200 });
      return Response.json({ full_name: 'khaledwalid164-dev/AI-Agent-Bridge', description: 'Multi-agent bridge', stargazers_count: 10, language: 'JavaScript', topics: ['mcp', 'ai'], html_url: 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge' });
    },
  });
  assert.equal(gh.ok, true);
  assert.equal(gh.kind, 'github');
  assert.match(gh.excerpt, /AI-Agent-Bridge/);

  const yt = await inspectSpecializedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
    fetchImpl: async () => Response.json({ title: 'Demo Video', author_name: 'Channel', thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }),
  });
  assert.equal(yt.ok, true);
  assert.equal(yt.kind, 'youtube');
  assert.match(yt.excerpt, /Demo Video/);

  assert.equal(await inspectSpecializedUrl('https://example.com/article'), null);
});

test('W18-B: runTelegramSuperpower accepts depthPlan/liveAwareness and attaches verified photo artifact', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const res = await runTelegramSuperpower({
    prompt: 'اشرحلي عمود التقطير بالصور',
    env: { GROQ_API_KEY: 'fixture-key' },
    depthPlan: { mode: 'balanced', directive: 'Be clear and friendly.' },
    liveAwareness: 'Live cloud engines active.',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('api.groq.com')) {
        return Response.json({ choices: [{ message: { content: 'شرح عمود التقطير مبسط مع المراحل [S1].' } }] });
      }
      if (u.includes('ar.wikipedia.org/w/api.php') || u.includes('en.wikipedia.org/w/api.php')) {
        return Response.json({
          query: { pages: { '1': { title: 'Distillation', fullurl: 'https://en.wikipedia.org/wiki/Distillation', extract: 'Distillation separates liquids.', thumbnail: { source: 'https://upload.wikimedia.org/col.png', width: 640, height: 480 } } } },
        });
      }
      if (u.includes('col.png')) return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } });
      if (u.includes('commons.wikimedia.org')) return Response.json({ query: { pages: {} } });
      return new Response('', { status: 404 });
    },
  });
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.images) && res.images.length >= 1);
  assert.ok(res.artifacts.some(a => a.kind === 'photo' && a.content_type === 'image/png'));
});
