import { assertPublicUrl, readBoundedJsonBody, readBoundedTextBody } from './security.mjs';

const MAX_URLS = 3;
const MAX_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 262144;
const MAX_REDIRECTS = 3;
const MAX_TEXT_CHARS = 6000;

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
  ).replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
  return { title, text };
}

async function isolatedGetText(url, { timeoutMs = MAX_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = fetch } = {}) {
  let currentUrl = assertPublicUrl(url);
  const cappedTimeout = clampTimeout(timeoutMs);
  const cappedBytes = clampBytes(maxBytes);
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(cappedTimeout) : undefined;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.1',
        'User-Agent': 'AI-Agent-Bridge-WebResearch/1.0',
      },
      ...(signal ? { signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) throw new Error('Redirect without location');
      if (hop === MAX_REDIRECTS) throw new Error('Too many redirects');
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (!res.ok) {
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
  if (isYouTubeUrl(safeUrl)) {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(safeUrl)}&format=json`;
    const res = await isolatedGetText(oembedUrl, { timeoutMs, maxBytes, fetchImpl });
    const data = JSON.parse(res.body || '{}');
    const title = String(data.title || '').trim();
    const author = String(data.author_name || '').trim();
    const provider = String(data.provider_name || 'YouTube').trim();
    const summary = [title && `Title: ${title}`, author && `Channel: ${author}`, `Provider: ${provider}`].filter(Boolean).join('\n');
    return {
      ok: true,
      kind: 'youtube-oembed',
      url: safeUrl,
      title,
      text: summary,
      wrapped: wrapUntrustedWebContent(summary, { url: safeUrl }),
    };
  }

  const res = await isolatedGetText(safeUrl, { timeoutMs, maxBytes, fetchImpl });
  const isHtml = res.contentType.includes('html') || /<html|<head|<body|<title/i.test(res.body.slice(0, 512));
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
  const model = (typeof env?.GEMINI_SEARCH_MODEL === 'string' && env.GEMINI_SEARCH_MODEL.trim()) || 'gemini-2.5-flash';
  const endpoint = assertPublicUrl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`);
  const cappedTimeout = clampTimeout(timeoutMs);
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
  if (!res.ok) throw new Error(`Gemini search HTTP ${res.status}`);
  const data = await readBoundedJsonBody(res, MAX_RESPONSE_BYTES);
  const candidate = data?.candidates?.[0];
  const summary = (candidate?.content?.parts || []).map(p => p?.text || '').join('\n').trim();
  const sources = sanitizeGroundedSources(candidate?.groundingMetadata?.groundingChunks || []);
  if (!summary && sources.length === 0) return null;
  return {
    ok: true,
    source: 'gemini-google-search',
    summary,
    sources,
    wrapped: wrapUntrustedWebContent(summary, { source: 'gemini-google-search' }),
  };
}

async function runKeylessFallbackSearch(query, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) return { ok: false, source: 'none', summary: '', sources: [], wrapped: '' };
  const sources = [];
  const parts = [];

  try {
    const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
    const ddg = await isolatedGetText(ddgUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
    const json = JSON.parse(ddg.body || '{}');
    if (json.AbstractText) parts.push(String(json.AbstractText).trim());
    if (json.AbstractURL) {
      try {
        sources.push({ title: String(json.Heading || 'DuckDuckGo').trim(), url: assertPublicUrl(json.AbstractURL) });
      } catch { /* ignore unsafe */ }
    }
    for (const topic of (json.RelatedTopics || []).slice(0, 3)) {
      if (topic?.Text) parts.push(String(topic.Text).trim());
      if (topic?.FirstURL) {
        try {
          sources.push({ title: String(topic.Text || 'Result').slice(0, 80), url: assertPublicUrl(topic.FirstURL) });
        } catch { /* ignore unsafe */ }
      }
    }
  } catch {
    // Continue to Wikipedia fallback.
  }

  if (parts.length === 0) {
    try {
      const wikiSlug = encodeURIComponent(q.replace(/\s+/g, '_'));
      const wikiUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${wikiSlug}`;
      const wiki = await isolatedGetText(wikiUrl, { timeoutMs, maxBytes: MAX_RESPONSE_BYTES, fetchImpl });
      const json = JSON.parse(wiki.body || '{}');
      if (json.extract) parts.push(String(json.extract).trim());
      const pageUrl = json?.content_urls?.desktop?.page;
      if (pageUrl) {
        try {
          sources.push({ title: String(json.title || 'Wikipedia').trim(), url: assertPublicUrl(pageUrl) });
        } catch { /* ignore unsafe */ }
      }
    } catch {
      // No keyless result available.
    }
  }

  const summary = parts.join('\n').trim().slice(0, MAX_TEXT_CHARS);
  return {
    ok: Boolean(summary || sources.length),
    source: parts.length ? 'keyless-web-search' : 'none',
    summary,
    sources: sources.slice(0, 5),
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

export async function runIsolatedWebSearch(query, env = {}, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, source: 'none', summary: '', sources: [], wrapped: '' };
  try {
    const gemini = await runGeminiGroundedSearch(q, env, { fetchImpl, timeoutMs });
    if (gemini) return gemini;
  } catch {
    // Fall back to keyless DuckDuckGo / Wikipedia.
  }
  return runKeylessFallbackSearch(q, { fetchImpl, timeoutMs });
}
