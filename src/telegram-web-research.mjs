import { assertPublicUrl, readBoundedJsonBody, readBoundedTextBody } from './security.mjs';
import { extractOgImageFromHtml, inspectSpecializedUrl } from './telegram-url-inspector.mjs';

const MAX_URLS = 3;
const MAX_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 262144;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024; // 3 MiB
const MAX_REDIRECTS = 3;
const MAX_TEXT_CHARS = 6000;

const GEMINI_SEARCH_MODELS = Object.freeze(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
const ALLOWED_GEMINI_SEARCH_MODELS = new Set([
  ...GEMINI_SEARCH_MODELS,
  'gemini-3.5-flash',
  'gemini-3-flash-preview',
]);

const CODE_BOOSTER_RE = /\b(?:github|repo|repository|npm|crate|package|library|framework|code|python|javascript|typescript|rust|golang|java|c\+\+|sql|react|nextjs|node\.?js|docker|kubernetes|cloudflare|worker|api|sdk|error|exception|stack\s*trace|bug|regex|algorithm|cli|stackoverflow)\b|برمجة|كود|خطأ|مكتبة|جيتهب/i;
const SCIENCE_BOOSTER_RE = /\b(?:arxiv|paper|research|theorem|equation|integral|differential|calculus|matrix|algebra|physics|quantum|chemistry|chemical|thermodynamic|enthalpy|entropy|distillation|reactor|heat\s*transfer|fluid\s*mechanics|mechanics|circuit|signal|neural|transformer|diffusion|astrophysics|astronomy|biology|genetics|molecule|photosynthesis)\b|فيزياء|كيمياء|رياضيات|هندسة|تقطير|ديناميكا|حرارة|معادلة|نظرية|ورقة\s+علمية|التمثيل\s+الضوئي/i;
const MEDICINE_BOOSTER_RE = /\b(?:pubmed|medicine|medical|clinical|trial|disease|symptom|symptoms|treatment|therapy|drug|medication|pharmacology|diagnosis|pathology|cancer|diabetes|hypertension|cardiology|neurology|vaccine|virus|bacteria|antibiotic|dosage|anatomy|health)\b|طب|طبي|مرض|أعراض|اعراض|علاج|دواء|أدوية|ادوية|تشخيص|سرطان|سكري|ضغط\s+الدم|لقاح|صحة/i;

const NON_RASTER_URL_RE = /\.(?:svg|ico|gif)(?:$|[?#])/i;
const ICON_LOGO_NAME_RE = /(?:^|[/._-])(?:favicon|sprite|pixel|spacer|1x1|blank|emoji|badge|shield)(?:[/._-]|$|\.)/i;

function clampTimeout(timeoutMs) {
  const n = Number(timeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(100, Math.trunc(n))) : MAX_TIMEOUT_MS;
}

function clampBytes(maxBytes) {
  const n = Number(maxBytes);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_RESPONSE_BYTES, Math.max(1, Math.trunc(n))) : MAX_RESPONSE_BYTES;
}

const HTML_ENTITY_DECODE_MAP = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
});

function decodeHtmlEntities(str) {
  return String(str || '').replace(
    /&(?:amp|lt|gt|quot|#39|apos|nbsp);/gi,
    (entity) => HTML_ENTITY_DECODE_MAP[entity.toLowerCase()] ?? entity,
  );
}

function stripTagsLinear(html) {
  const s = String(html || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) {
      out += s.slice(i);
      break;
    }
    if (lt > i) out += s.slice(i, lt);
    const gt = s.indexOf('>', lt + 1);
    if (gt === -1) break;
    out += ' ';
    i = gt + 1;
  }
  return decodeHtmlEntities(out).replace(/\s+/g, ' ').trim();
}

function stripTrailingUrlPunctuation(raw) {
  let s = String(raw || '').trim();
  while (s.length > 0) {
    // Strip ASCII and Arabic trailing sentence punctuation, quotes, and guillemets.
    const next = s.replace(/[.,;:!?'"\u060C\u061B\u061F\u00AB\u00BB\u201C\u201D\u2018\u2019\u2026]+$/u, '');
    if (next !== s) { s = next; continue; }
    // Only strip closing brackets/parens when unbalanced (preserves wiki URLs like Foo_(bar)).
    const last = s[s.length - 1];
    if (last === ')' && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) { s = s.slice(0, -1); continue; }
    if (last === ']' && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) { s = s.slice(0, -1); continue; }
    if (last === '}' && (s.match(/\{/g) || []).length < (s.match(/\}/g) || []).length) { s = s.slice(0, -1); continue; }
    break;
  }
  return s;
}

export function extractSafeUrls(text, { entities = null } = {}) {
  const input = String(text || '');
  const candidates = [];
  // B28: Prefer Telegram entities first (exact UTF-16 spans / explicit text_link URLs).
  if (Array.isArray(entities) && entities.length > 0) {
    for (const ent of entities) {
      if (!ent || typeof ent !== 'object') continue;
      if (ent.type === 'text_link' && typeof ent.url === 'string') {
        candidates.push(ent.url);
      } else if (ent.type === 'url' && Number.isInteger(ent.offset) && Number.isInteger(ent.length) && ent.offset >= 0 && ent.length > 0) {
        candidates.push(input.slice(ent.offset, ent.offset + ent.length));
      }
    }
  }
  const matches = input.match(/https?:\/\/[^\s<>[\]"'\u060C\u061B\u061F\u00AB\u00BB\u201C\u201D\u2018\u2019\u2026]+/giu) || [];
  candidates.push(...matches);

  const seen = new Set();
  const safe = [];
  for (const raw of candidates) {
    const cleaned = stripTrailingUrlPunctuation(raw);
    try {
      const normalized = assertPublicUrl(cleaned);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        safe.push(normalized);
        if (safe.length >= MAX_URLS) break;
      }
    } catch {
      // Skip non-HTTPS or SSRF-blocked URLs.
    }
  }
  return safe;
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function wrapUntrustedWebContent(content, { url = '', source = '' } = {}) {
  const attr = url ? ` url="${escapeXmlAttr(url)}"` : (source ? ` source="${escapeXmlAttr(source)}"` : '');
  const body = String(content || '')
    .trim()
    .replace(/<(\s*\/?\s*untrusted_web_content\b)/gi, '&lt;$1')
    .slice(0, MAX_TEXT_CHARS);
  return `<untrusted_web_content${attr}>\n${body}\n</untrusted_web_content>`;
}

function stripHtmlBlockLinear(html, tagName) {
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let out = '';
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    const nextChar = lower[start + openToken.length] || '';
    if (nextChar && !/[\s>/]/.test(nextChar)) {
      out += html.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += html.slice(pos, start) + ' ';
    const openEnd = lower.indexOf('>', start + openToken.length);
    if (openEnd === -1) break;
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) break;
    const closeEnd = lower.indexOf('>', closeStart + closeToken.length);
    pos = closeEnd === -1 ? html.length : closeEnd + 1;
  }
  return out;
}

export function extractReadableHtml(html) {
  const raw = String(html || '');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities(titleMatch?.[1] || '').replace(/\s+/g, ' ').trim();
  const stripped = stripHtmlBlockLinear(
    stripHtmlBlockLinear(stripHtmlBlockLinear(raw, 'script'), 'style'),
    'noscript',
  );
  const text = stripTagsLinear(stripped).slice(0, MAX_TEXT_CHARS);
  return { title, text };
}

async function isolatedGetText(url, { timeoutMs = MAX_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = fetch, headers = {} } = {}) {
  let currentUrl = assertPublicUrl(url);
  const cappedTimeout = clampTimeout(timeoutMs);
  const cappedBytes = clampBytes(maxBytes);
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(cappedTimeout) : undefined;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/json,application/xml,text/plain;q=0.9,*/*;q=0.1',
        'User-Agent': 'AI-Agent-Bridge-WebResearch/1.0',
        ...headers,
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await res?.body?.cancel?.().catch(() => {});
      if (!location) throw new Error('Redirect without location');
      if (hop === MAX_REDIRECTS) throw new Error('Too many redirects');
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (!res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    const body = await readBoundedTextBody(res, cappedBytes);
    return { url: currentUrl, contentType, body };
  }
  throw new Error('Too many redirects');
}

function isYouTubeUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
  } catch {
    return false;
  }
}

function isGitHubUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'github.com' || host === 'raw.githubusercontent.com';
  } catch {
    return false;
  }
}

export async function fetchIsolatedWebPage(url, { timeoutMs = MAX_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = fetch } = {}) {
  const safeUrl = assertPublicUrl(url);
  try {
    const specialized = await inspectSpecializedUrl(safeUrl, { fetchImpl, timeoutMs });
    if (specialized?.ok) {
      return {
        ok: true,
        kind: specialized.kind === 'youtube' ? 'youtube-oembed' : specialized.kind,
        url: specialized.url,
        title: specialized.title,
        text: specialized.excerpt,
        ogImage: specialized.ogImage || null,
        links: specialized.links || [],
        wrapped: wrapUntrustedWebContent(specialized.excerpt, { url: specialized.url }),
      };
    }
  } catch (err) {
    if (isYouTubeUrl(safeUrl)) throw err;
    // For GitHub API errors/rate limits, fall back to direct isolated HTML/text fetch.
  }

  const res = await isolatedGetText(safeUrl, { timeoutMs, maxBytes, fetchImpl });
  const isHtml = res.contentType.includes('html') || /<html|<head|<body|<title/i.test(res.body.slice(0, 512));
  const ogImage = isHtml ? extractOgImageFromHtml(res.body, res.url) : null;
  const { title, text } = isHtml
    ? extractReadableHtml(res.body)
    : { title: '', text: String(res.body || '').trim().slice(0, MAX_TEXT_CHARS) };
  const combined = title ? `Title: ${title}\n\n${text}` : text;
  return {
    ok: true,
    kind: isGitHubUrl(res.url) ? 'github' : (isHtml ? 'html' : 'text'),
    url: res.url,
    title,
    text,
    ogImage,
    wrapped: wrapUntrustedWebContent(combined, { url: res.url }),
  };
}

function sanitizeGroundedSources(chunks = []) {
  const seen = new Set();
  const sources = [];
  for (const chunk of chunks) {
    const rawUri = chunk?.web?.uri;
    if (!rawUri) continue;
    try {
      const safeUri = assertPublicUrl(rawUri);
      if (seen.has(safeUri)) continue;
      seen.add(safeUri);
      sources.push({
        title: String(chunk?.web?.title || safeUri).trim().slice(0, 160),
        url: safeUri,
      });
    } catch {
      // Drop unsafe URLs.
    }
  }
  return sources.slice(0, 5);
}

async function runGeminiGroundedSearch(query, env, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const apiKey = typeof env?.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) return null;
  const customModel = typeof env?.GEMINI_SEARCH_MODEL === 'string' ? env.GEMINI_SEARCH_MODEL.trim() : '';
  const models = customModel && ALLOWED_GEMINI_SEARCH_MODELS.has(customModel)
    ? [...new Set([customModel, ...GEMINI_SEARCH_MODELS])]
    : [...GEMINI_SEARCH_MODELS];
  const cappedTimeout = clampTimeout(timeoutMs);

  let lastError = null;
  for (const model of models) {
    const endpoint = assertPublicUrl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`);
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(cappedTimeout) : undefined;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: String(query || '').slice(0, 1500) }] }],
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
      }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      lastError = new Error(`Gemini search HTTP ${res.status}`);
      await res?.body?.cancel?.().catch(() => {});
      if (res.status === 400 || res.status === 404 || res.status === 429) {
        continue;
      }
      throw lastError;
    }
    const data = await readBoundedJsonBody(res, MAX_RESPONSE_BYTES);
    const candidate = data?.candidates?.[0];
    const summary = (candidate?.content?.parts || []).map(p => p?.text || '').join('\n').trim();
    const sources = sanitizeGroundedSources(candidate?.groundingMetadata?.groundingChunks || []);
    if (!summary && sources.length === 0) return null;
    return {
      ok: true,
      source: 'gemini-google-search',
      model,
      summary,
      sources,
      images: [],
      wrapped: wrapUntrustedWebContent(summary, { source: 'gemini-google-search' }),
    };
  }
  if (lastError) throw lastError;
  return null;
}

function extractAttrFromTagLinear(tag, attrName) {
  const lower = tag.toLowerCase();
  const needle = `${attrName.toLowerCase()}=`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return '';
    if (idx > 0 && !/[\s<]/.test(lower[idx - 1])) {
      pos = idx + needle.length;
      continue;
    }
    let valStart = idx + needle.length;
    while (valStart < tag.length && /\s/.test(tag[valStart])) valStart += 1;
    const quote = tag[valStart];
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, valStart + 1);
      if (end === -1) return '';
      return decodeHtmlEntities(tag.slice(valStart + 1, end).trim());
    }
    let end = valStart;
    while (end < tag.length && !/[\s>]/.test(tag[end])) end += 1;
    return decodeHtmlEntities(tag.slice(valStart, end).trim());
  }
  return '';
}

function decodeDdgRedirectUrl(rawHref) {
  const href = String(rawHref || '').trim();
  if (!href) return null;
  const candidate = href.startsWith('//') ? `https:${href}` : (href.startsWith('/') ? `https://duckduckgo.com${href}` : href);
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  const uddg = parsed.searchParams.get('uddg');
  const target = uddg ? uddg : candidate;
  try {
    const targetUrl = new URL(target);
    const targetHost = targetUrl.hostname.toLowerCase();
    if ((targetHost === 'duckduckgo.com' || targetHost.endsWith('.duckduckgo.com')) && targetUrl.pathname.startsWith('/y.js')) {
      return null;
    }
    return assertPublicUrl(targetUrl.toString());
  } catch {
    return null;
  }
}

function findTagInnerTextLinear(html, startPos, tagName, maxStopPos) {
  const closeToken = `</${tagName.toLowerCase()}>`;
  const lower = html.toLowerCase();
  const endTag = lower.indexOf(closeToken, startPos);
  const bound = endTag !== -1 && (maxStopPos === -1 || endTag < maxStopPos) ? endTag : maxStopPos;
  if (bound === -1 || bound <= startPos) return '';
  return stripTagsLinear(html.slice(startPos, bound));
}

export function parseDuckDuckGoHtmlLite(html, maxResults = 5) {
  const raw = String(html || '');
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const anchors = [];
  let pos = 0;
  while (pos < raw.length && anchors.length < maxResults * 2) {
    const classIdx = lower.indexOf('result__a', pos);
    if (classIdx === -1) break;
    const tagStart = lower.lastIndexOf('<a', classIdx);
    const tagEnd = raw.indexOf('>', classIdx);
    if (tagStart === -1 || tagEnd === -1 || classIdx - tagStart > 400) {
      pos = classIdx + 9;
      continue;
    }
    const openTag = raw.slice(tagStart, tagEnd + 1);
    const closeIdx = lower.indexOf('</a>', tagEnd + 1);
    const title = closeIdx !== -1 ? stripTagsLinear(raw.slice(tagEnd + 1, closeIdx)) : '';
    const safeUrl = decodeDdgRedirectUrl(extractAttrFromTagLinear(openTag, 'href'));
    anchors.push({ tagStart, afterTag: closeIdx !== -1 ? closeIdx + 4 : tagEnd + 1, title, safeUrl });
    pos = closeIdx !== -1 ? closeIdx + 4 : tagEnd + 1;
  }

  const results = [];
  const seen = new Set();
  for (let i = 0; i < anchors.length && results.length < maxResults; i += 1) {
    const cur = anchors[i];
    if (!cur.safeUrl || seen.has(cur.safeUrl)) continue;
    const nextAnchorPos = i + 1 < anchors.length ? anchors[i + 1].tagStart : raw.length;
    let snippet = '';
    const snipClassIdx = lower.indexOf('result__snippet', cur.afterTag);
    if (snipClassIdx !== -1 && snipClassIdx < nextAnchorPos) {
      const snipOpenStart = lower.lastIndexOf('<', snipClassIdx);
      const snipOpenEnd = raw.indexOf('>', snipClassIdx);
      if (snipOpenStart !== -1 && snipOpenEnd !== -1 && snipOpenEnd < nextAnchorPos) {
        const isAnchorSnip = lower.slice(snipOpenStart, snipOpenStart + 2) === '<a';
        snippet = findTagInnerTextLinear(raw, snipOpenEnd + 1, isAnchorSnip ? 'a' : 'div', nextAnchorPos);
      }
    }
    seen.add(cur.safeUrl);
    results.push({
      title: (cur.title || cur.safeUrl).slice(0, 180),
      url: cur.safeUrl,
      snippet: snippet.slice(0, 400),
    });
  }
  return results;
}

async function searchDuckDuckGoHtml(query, { fetchImpl, timeoutMs }) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await isolatedGetText(url, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const items = parseDuckDuckGoHtmlLite(res.body, 5);
  return { engine: 'ddg-html', items };
}

async function searchWikipediaApi(query, lang, { fetchImpl, timeoutMs }) {
  const url = `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=3&prop=extracts|pageimages|info&inprop=url&exintro=1&explaintext=1&exchars=450&piprop=thumbnail&pithumbsize=960&format=json`;
  const res = await isolatedGetText(url, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const json = JSON.parse(res.body || '{}');
  const pages = Object.values(json?.query?.pages || {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  const items = [];
  const images = [];
  for (const p of pages.slice(0, 3)) {
    const title = String(p?.title || '').trim();
    const rawPageUrl = p?.fullurl || (title ? `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}` : '');
    let safePageUrl = null;
    try { safePageUrl = rawPageUrl ? assertPublicUrl(rawPageUrl) : null; } catch { safePageUrl = null; }
    if (!safePageUrl) continue;
    const extract = String(p?.extract || '').replace(/\s+/g, ' ').trim().slice(0, 450);
    items.push({ title: title || 'Wikipedia', url: safePageUrl, snippet: extract });
    const thumb = p?.thumbnail?.source;
    if (typeof thumb === 'string' && thumb.trim()) {
      try {
        const safeImg = assertPublicUrl(thumb.trim());
        images.push({
          url: safeImg,
          title: title || 'Wikipedia image',
          sourceUrl: safePageUrl,
          width: Number(p?.thumbnail?.width) || null,
          height: Number(p?.thumbnail?.height) || null,
        });
      } catch {
        // Ignore unsafe thumbnail URL.
      }
    }
  }
  return { engine: `wiki-${lang}`, items, images };
}

async function searchGitHubReposBooster(query, { fetchImpl, timeoutMs }) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=3`;
  const res = await isolatedGetText(url, {
    timeoutMs,
    maxBytes: MAX_RESPONSE_BYTES,
    fetchImpl,
    headers: { Accept: 'application/vnd.github+json' },
  });
  const json = JSON.parse(res.body || '{}');
  const items = [];
  for (const r of (json?.items || []).slice(0, 3)) {
    try {
      const safeUrl = assertPublicUrl(r?.html_url);
      const stars = Number.isFinite(Number(r?.stargazers_count)) ? `★${r.stargazers_count}` : '';
      const lang = r?.language ? `[${r.language}]` : '';
      const desc = String(r?.description || '').trim();
      items.push({
        title: String(r?.full_name || safeUrl).slice(0, 160),
        url: safeUrl,
        snippet: [lang, stars, desc].filter(Boolean).join(' ').slice(0, 350),
      });
    } catch {
      // Skip unsafe URL.
    }
  }
  return { engine: 'github-search', items };
}

async function searchStackExchangeBooster(query, { fetchImpl, timeoutMs }) {
  const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=3`;
  const res = await isolatedGetText(url, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const json = JSON.parse(res.body || '{}');
  const items = [];
  for (const qItem of (json?.items || []).slice(0, 3)) {
    try {
      const safeUrl = assertPublicUrl(qItem?.link);
      const title = decodeHtmlEntities(String(qItem?.title || safeUrl)).slice(0, 160);
      const score = Number.isFinite(Number(qItem?.score)) ? `score:${qItem.score}` : '';
      const answers = Number.isFinite(Number(qItem?.answer_count)) ? `answers:${qItem.answer_count}` : '';
      items.push({
        title,
        url: safeUrl,
        snippet: [score, answers, qItem?.is_answered ? 'answered' : ''].filter(Boolean).join(' '),
      });
    } catch {
      // Skip unsafe URL.
    }
  }
  return { engine: 'stackexchange', items };
}

function extractXmlTagLinear(block, tagName) {
  const lower = block.toLowerCase();
  const open = `<${tagName.toLowerCase()}`;
  const close = `</${tagName.toLowerCase()}>`;
  const start = lower.indexOf(open);
  if (start === -1) return '';
  const openEnd = block.indexOf('>', start + open.length);
  if (openEnd === -1) return '';
  const end = lower.indexOf(close, openEnd + 1);
  if (end === -1) return '';
  return decodeHtmlEntities(block.slice(openEnd + 1, end)).replace(/\s+/g, ' ').trim();
}

export function parseArxivAtomXml(xml, maxResults = 3) {
  const raw = String(xml || '');
  const lower = raw.toLowerCase();
  const items = [];
  let pos = 0;
  while (pos < raw.length && items.length < maxResults) {
    const start = lower.indexOf('<entry', pos);
    if (start === -1) break;
    const end = lower.indexOf('</entry>', start + 6);
    if (end === -1) break;
    const entry = raw.slice(start, end + 8);
    pos = end + 8;
    const title = extractXmlTagLinear(entry, 'title');
    const summary = extractXmlTagLinear(entry, 'summary').slice(0, 400);
    const idUrl = extractXmlTagLinear(entry, 'id').replace(/^http:\/\//i, 'https://');
    try {
      const safeUrl = assertPublicUrl(idUrl);
      items.push({ title: (title || 'arXiv paper').slice(0, 180), url: safeUrl, snippet: summary });
    } catch {
      // Skip unsafe URL.
    }
  }
  return items;
}

async function searchArxivBooster(query, { fetchImpl, timeoutMs }) {
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=3`;
  const res = await isolatedGetText(url, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  return { engine: 'arxiv', items: parseArxivAtomXml(res.body, 3) };
}

async function searchPubMedBooster(query, { fetchImpl, timeoutMs }) {
  const esearchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmax=3&retmode=json`;
  const esearchRes = await isolatedGetText(esearchUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const esearchJson = JSON.parse(esearchRes.body || '{}');
  const ids = (esearchJson?.esearchresult?.idlist || []).filter(id => /^\d+$/.test(String(id))).slice(0, 3);
  if (ids.length === 0) return { engine: 'pubmed', items: [] };

  const esummaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json`;
  const summaryRes = await isolatedGetText(esummaryUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const summaryJson = JSON.parse(summaryRes.body || '{}');
  const items = [];
  for (const id of ids) {
    const rec = summaryJson?.result?.[id];
    if (!rec) continue;
    try {
      const safeUrl = assertPublicUrl(`https://pubmed.ncbi.nlm.nih.gov/${id}/`);
      const title = String(rec.title || `PubMed ${id}`).trim().slice(0, 180);
      const meta = [rec.source, rec.pubdate].filter(Boolean).join(' · ');
      items.push({ title, url: safeUrl, snippet: meta });
    } catch {
      // Skip unsafe URL.
    }
  }
  return { engine: 'pubmed', items };
}

async function searchDuckDuckGoInstantJson(query, { fetchImpl, timeoutMs }) {
  const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const ddg = await isolatedGetText(ddgUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
  const json = JSON.parse(ddg.body || '{}');
  const items = [];
  if (json.AbstractText || json.AbstractURL) {
    let url = null;
    try { if (json.AbstractURL) url = assertPublicUrl(json.AbstractURL); } catch { url = null; }
    items.push({
      title: String(json.Heading || 'DuckDuckGo').trim(),
      url,
      snippet: String(json.AbstractText || '').trim(),
    });
  }
  for (const topic of (json.RelatedTopics || []).slice(0, 3)) {
    let url = null;
    try { if (topic?.FirstURL) url = assertPublicUrl(topic.FirstURL); } catch { url = null; }
    if (topic?.Text || url) {
      items.push({
        title: String(topic?.Text || 'Result').slice(0, 80),
        url,
        snippet: String(topic?.Text || '').trim(),
      });
    }
  }
  return items;
}

async function runKeylessFallbackSearch(query, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) return { ok: false, source: 'none', summary: '', sources: [], images: [], wrapped: '' };

  const hasArabic = /[\u0600-\u06ff]/u.test(q);
  const tasks = [
    searchDuckDuckGoHtml(q, { fetchImpl, timeoutMs }),
    searchWikipediaApi(q, 'en', { fetchImpl, timeoutMs }),
  ];
  if (hasArabic) tasks.push(searchWikipediaApi(q, 'ar', { fetchImpl, timeoutMs }));
  if (CODE_BOOSTER_RE.test(q)) {
    tasks.push(searchGitHubReposBooster(q, { fetchImpl, timeoutMs }));
    tasks.push(searchStackExchangeBooster(q, { fetchImpl, timeoutMs }));
  }
  if (SCIENCE_BOOSTER_RE.test(q)) {
    tasks.push(searchArxivBooster(q, { fetchImpl, timeoutMs }));
  }
  if (MEDICINE_BOOSTER_RE.test(q)) {
    tasks.push(searchPubMedBooster(q, { fetchImpl, timeoutMs }));
  }

  const settled = await Promise.allSettled(tasks);
  const sources = [];
  const seenUrls = new Set();
  const images = [];
  const seenImages = new Set();
  const parts = [];
  let ddgHtmlCount = 0;

  for (const res of settled) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { engine, items = [], images: engImages = [] } = res.value;
    if (engine === 'ddg-html') ddgHtmlCount = items.length;
    for (const item of items) {
      if (item.url && !seenUrls.has(item.url)) {
        seenUrls.add(item.url);
        sources.push({ title: String(item.title || item.url).slice(0, 160), url: item.url });
      }
      const line = [item.title, item.snippet].filter(Boolean).join(': ').trim();
      if (line) parts.push(line);
    }
    for (const img of engImages) {
      if (img?.url && !seenImages.has(img.url)) {
        seenImages.add(img.url);
        images.push(img);
      }
    }
  }

  // Fallback to DuckDuckGo Instant Answer JSON if DDG HTML Lite yielded 0 results.
  if (ddgHtmlCount === 0) {
    try {
      const iaItems = await searchDuckDuckGoInstantJson(q, { fetchImpl, timeoutMs });
      for (const item of iaItems) {
        if (item.url && !seenUrls.has(item.url)) {
          seenUrls.add(item.url);
          sources.push({ title: String(item.title || item.url).slice(0, 160), url: item.url });
        }
        if (item.snippet) parts.push(item.snippet);
      }
    } catch {
      // Ignore Instant Answer fallback failure.
    }
  }

  const summary = [...new Set(parts)].join('\n').trim().slice(0, MAX_TEXT_CHARS);
  return {
    ok: Boolean(summary || sources.length),
    source: (summary || sources.length) ? 'keyless-web-search' : 'none',
    summary,
    sources: sources.slice(0, 8),
    images: images.slice(0, 6),
    wrapped: summary ? wrapUntrustedWebContent(summary, { source: 'keyless-web-search' }) : '',
  };
}

export function extractSearchSourceUrls(searchResult, { exclude = new Set(), max = MAX_URLS } = {}) {
  const cap = Math.max(0, Math.min(MAX_URLS, Number(max) || MAX_URLS));
  if (!cap || !searchResult?.sources?.length) return [];
  const urls = [];
  const seen = new Set(exclude);
  for (const s of searchResult.sources) {
    if (!s?.url) continue;
    try {
      const safe = assertPublicUrl(s.url);
      if (!seen.has(safe)) {
        seen.add(safe);
        urls.push(safe);
        if (urls.length >= cap) break;
      }
    } catch {
      // Skip unsafe URLs.
    }
  }
  return urls;
}

export function detectRasterImageMagic(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return { mimeType: 'image/png', ext: 'png' };
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  return null;
}

export function isEligibleImageCandidate(candidate) {
  if (!candidate?.url) return false;
  let safeUrl;
  try {
    safeUrl = assertPublicUrl(candidate.url);
  } catch {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(safeUrl);
  } catch {
    return false;
  }
  if (NON_RASTER_URL_RE.test(parsed.pathname)) return false;
  if (ICON_LOGO_NAME_RE.test(parsed.pathname)) return false;
  const mime = String(candidate.mimeType || candidate.mime || '').toLowerCase().split(';')[0].trim();
  if (mime && !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime)) return false;
  const w = Number(candidate.width);
  const h = Number(candidate.height);
  if ((Number.isFinite(w) && w > 0 && w < 150) || (Number.isFinite(h) && h > 0 && h < 150)) return false;
  return safeUrl;
}

export async function runIsolatedWebSearch(query, env = {}, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, source: 'none', summary: '', sources: [], images: [], wrapped: '' };
  try {
    const gemini = await runGeminiGroundedSearch(q, env, { fetchImpl, timeoutMs });
    if (gemini) return gemini;
  } catch {
    // Fall back to keyless multi-engine search.
  }
  return runKeylessFallbackSearch(q, { fetchImpl, timeoutMs });
}

async function readBoundedBinaryBytes(response, maxBytes = MAX_IMAGE_BYTES) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const reader = response?.body?.getReader?.();
  if (!reader) {
    if (typeof response?.arrayBuffer !== 'function') return null;
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : null;
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchVerifiedImageBytes(rawUrl, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  let currentUrl = assertPublicUrl(rawUrl);
  const cappedTimeout = clampTimeout(timeoutMs);
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(cappedTimeout) : undefined;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1',
        'User-Agent': 'AI-Agent-Bridge-WebResearch/1.0',
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await res?.body?.cancel?.().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) return null;
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (!res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      return null;
    }
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase().split(';')[0].trim();
    if (ct && ct !== 'application/octet-stream' && !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(ct)) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    const bytes = await readBoundedBinaryBytes(res, MAX_IMAGE_BYTES);
    if (!bytes) return null;
    const magic = detectRasterImageMagic(bytes);
    if (!magic) return null;
    return { url: currentUrl, bytes, mimeType: magic.mimeType, ext: magic.ext };
  }
  return null;
}

function buildSafeImageFilename(title, url, ext, index) {
  let rawStem = String(title || '').trim();
  if (!rawStem) {
    try {
      rawStem = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch {
      rawStem = '';
    }
  }
  const stem = rawStem
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[^a-zA-Z0-9\u0600-\u06FF_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || `web_image_${index + 1}`;
  return `${stem}.${ext}`;
}

export async function searchVerifiedWebImages(
  query,
  { arabic = false, visitedImages = [], maxImages = 2, fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {},
) {
  const q = String(query || '').trim().slice(0, 240);
  const cap = Math.max(0, Math.min(4, Number(maxImages) || 2));
  if (!cap) return [];

  const candidates = [];
  const seen = new Set();
  const addCandidate = (c) => {
    const safeUrl = isEligibleImageCandidate(c);
    if (!safeUrl || seen.has(safeUrl)) return;
    seen.add(safeUrl);
    candidates.push({
      url: safeUrl,
      title: String(c?.title || '').trim().slice(0, 140),
      sourceUrl: (() => {
        try { return c?.sourceUrl ? assertPublicUrl(c.sourceUrl) : null; } catch { return null; }
      })(),
    });
  };

  for (const img of Array.isArray(visitedImages) ? visitedImages : []) {
    if (typeof img === 'string') addCandidate({ url: img });
    else if (img && typeof img === 'object') addCandidate(img);
  }

  if (q) {
    try {
      const commonsUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=4&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=960&format=json`;
      const res = await isolatedGetText(commonsUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
      const json = JSON.parse(res.body || '{}');
      const pages = Object.values(json?.query?.pages || {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
      for (const p of pages) {
        const info = Array.isArray(p?.imageinfo) ? p.imageinfo[0] : null;
        if (!info) continue;
        const imgUrl = info.thumburl || info.url;
        if (!imgUrl) continue;
        addCandidate({
          url: imgUrl,
          title: String(p?.title || '').replace(/^File:/i, '').trim() || (arabic ? 'صورة مرجعية' : 'Reference image'),
          sourceUrl: info.descriptionurl || null,
          mime: info.mime,
          width: info.thumbwidth || info.width,
          height: info.thumbheight || info.height,
        });
      }
    } catch {
      // Wikimedia Commons failure is non-fatal; proceed with visitedImages.
    }
  }

  const verified = [];
  for (const candidate of candidates.slice(0, cap + 3)) {
    if (verified.length >= cap) break;
    try {
      const downloaded = await fetchVerifiedImageBytes(candidate.url, { fetchImpl, timeoutMs });
      if (!downloaded) continue;
      verified.push({
        url: downloaded.url,
        title: candidate.title || (arabic ? 'صورة من الويب' : 'Web image'),
        sourceUrl: candidate.sourceUrl || downloaded.url,
        mimeType: downloaded.mimeType,
        bytes: downloaded.bytes,
        filename: buildSafeImageFilename(candidate.title, downloaded.url, downloaded.ext, verified.length),
      });
    } catch {
      // Skip failing/unsafe image download.
    }
  }
  return verified;
}
