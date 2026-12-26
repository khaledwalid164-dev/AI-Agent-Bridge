// Zero-Node organized HTML5 report builder, pure-JS PDF-1.4 generator, and auto-document gate.
// Runs identically in Cloudflare Workers and Node.js without fs, path, or Buffer.

const TEXT_ENCODER = new TextEncoder();

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHref(rawUrl, { allowAnchor = false } = {}) {
  const s = String(rawUrl ?? '').trim();
  if (!s) return null;
  if (allowAnchor && s.startsWith('#')) {
    return /^#[A-Za-z0-9_.:-]+$/.test(s) ? s : null;
  }
  if (!/^https:\/\//i.test(s)) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function analyzeScriptDensity(text = '') {
  const s = String(text ?? '');
  let arabic = 0;
  let latin = 0;
  let nonLatin = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if ((code >= 0x0600 && code <= 0x06ff) || (code >= 0x0750 && code <= 0x077f) || (code >= 0x08a0 && code <= 0x08ff) || (code >= 0xfb50 && code <= 0xfdff) || (code >= 0xfe70 && code <= 0xfeff)) {
      arabic += 1;
      nonLatin += 1;
    } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      latin += 1;
    } else if (code > 255) {
      nonLatin += 1;
    }
  }
  return { arabic, latin, nonLatin };
}

export function isArabicDominant(text = '') {
  const { arabic, latin } = analyzeScriptDensity(text);
  return arabic > 0 && arabic >= latin;
}

function renderInlineStyleSegment(segment, start = 0, limit = segment.length) {
  const out = [];
  let i = start;
  let literalStart = start;
  const flushLiteral = () => {
    if (i > literalStart) out.push(escapeHtml(segment.slice(literalStart, i)));
  };
  let noDoubleStar = false;
  let noDoubleUnder = false;
  let noSingleStar = false;
  let noSingleUnder = false;
  let failedSingleUnderEnd = -1;

  while (i < limit) {
    const ch = segment[i];
    if (ch === '*' && i + 1 < limit && segment[i + 1] === '*') {
      if (!noDoubleStar) {
        const end = segment.indexOf('**', i + 2);
        if (end > i + 2 && end < limit) {
          flushLiteral();
          out.push('<strong>', renderInlineStyleSegment(segment, i + 2, end), '</strong>');
          i = end + 2;
          literalStart = i;
          continue;
        }
        if (end === -1 || end >= limit) noDoubleStar = true;
      }
    }
    if (ch === '_' && i + 1 < limit && segment[i + 1] === '_') {
      if (!noDoubleUnder) {
        const end = segment.indexOf('__', i + 2);
        if (end > i + 2 && end < limit) {
          flushLiteral();
          out.push('<strong>', renderInlineStyleSegment(segment, i + 2, end), '</strong>');
          i = end + 2;
          literalStart = i;
          continue;
        }
        if (end === -1 || end >= limit) noDoubleUnder = true;
      }
    }
    if (ch === '*' && (i + 1 >= limit || segment[i + 1] !== '*')) {
      if (!noSingleStar) {
        const end = segment.indexOf('*', i + 1);
        if (end > i + 1 && end < limit) {
          flushLiteral();
          out.push('<em>', escapeHtml(segment.slice(i + 1, end)), '</em>');
          i = end + 1;
          literalStart = i;
          continue;
        }
        if (end === -1 || end >= limit) noSingleStar = true;
      }
    }
    if (ch === '_' && (i + 1 >= limit || segment[i + 1] !== '_') && (i === start || /\s/.test(segment[i - 1]))) {
      if (!noSingleUnder && i >= failedSingleUnderEnd) {
        const end = segment.indexOf('_', i + 1);
        if (end === -1 || end >= limit) {
          noSingleUnder = true;
        } else if (end > i + 1 && (end + 1 === limit || /[\s.,;:!?)]/.test(segment[end + 1]))) {
          flushLiteral();
          out.push('<em>', escapeHtml(segment.slice(i + 1, end)), '</em>');
          i = end + 1;
          literalStart = i;
          continue;
        } else {
          failedSingleUnderEnd = end;
        }
      }
    }
    if (ch === 'h' && i + 8 <= limit && segment.startsWith('https://', i)) {
      let end = i + 8;
      let parens = 0;
      while (end < limit) {
        const c = segment[end];
        if (/\s|[<>"'`]/.test(c)) break;
        if (c === '(') parens += 1;
        else if (c === ')') {
          if (parens === 0) break;
          parens -= 1;
        }
        end += 1;
      }
      while (end > i + 8 && /[.,;:!?،؛؟]/.test(segment[end - 1])) {
        end -= 1;
      }
      const rawUrl = segment.slice(i, end);
      const safe = sanitizeHref(rawUrl);
      flushLiteral();
      if (safe) {
        out.push(`<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(rawUrl)}</a>`);
      } else {
        out.push(escapeHtml(rawUrl));
      }
      i = end;
      literalStart = i;
      continue;
    }
    i += 1;
  }
  flushLiteral();
  return out.join('');
}

function buildLinkParenCloseMap(s) {
  const closeByMid = new Map();
  const stack = [];
  for (let idx = 0; idx < s.length; idx += 1) {
    const ch = s[idx];
    if (ch === '(') {
      stack.push(idx);
    } else if (ch === ')' && stack.length > 0) {
      const openIdx = stack.pop();
      if (openIdx > 0 && s[openIdx - 1] === ']') {
        closeByMid.set(openIdx - 1, idx);
      }
    }
  }
  return closeByMid;
}

function renderInlineMarkdown(text) {
  const s = String(text ?? '');
  const n = s.length;
  if (!n) return '';
  const linkCloseByMid = s.includes('](') ? buildLinkParenCloseMap(s) : null;
  const hasLinks = Boolean(linkCloseByMid?.size);

  const out = [];
  let i = 0;
  let nextTick = s.indexOf('`');
  let nextBracket = hasLinks ? s.indexOf('[') : -1;
  let nextMid = hasLinks ? s.indexOf('](') : -1;

  while (i < n) {
    if (nextTick !== -1 && nextTick < i) nextTick = s.indexOf('`', i);
    if (nextBracket !== -1 && nextBracket < i) nextBracket = s.indexOf('[', i);
    if (nextMid !== -1 && nextMid <= i) nextMid = s.indexOf('](', i + 1);

    if (s[i] === '`') {
      const end = nextTick === i ? s.indexOf('`', i + 1) : nextTick;
      if (end > i + 1) {
        out.push('<code>', escapeHtml(s.slice(i + 1, end)), '</code>');
        i = end + 1;
        nextTick = s.indexOf('`', i);
        continue;
      }
      if (end === -1) nextTick = -1;
    }

    if (hasLinks && s[i] === '[' && nextMid > i) {
      const closeP = linkCloseByMid.get(nextMid);
      if (closeP !== undefined && closeP > nextMid + 2) {
        const rawHref = s.slice(nextMid + 2, closeP).trim();
        const safe = sanitizeHref(rawHref, { allowAnchor: true });
        const labelHtml = renderInlineStyleSegment(s, i + 1, nextMid);
        if (safe) {
          const extra = safe.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"';
          out.push(`<a href="${escapeHtml(safe)}"${extra}>${labelHtml}</a>`);
        } else {
          out.push(labelHtml);
        }
        i = closeP + 1;
        continue;
      }
    }

    let next = n;
    if (nextTick !== -1 && nextTick < next) next = nextTick;
    if (nextBracket !== -1 && nextBracket < next) next = nextBracket;
    if (next === i) {
      out.push(escapeHtml(s[i]));
      i += 1;
    } else {
      out.push(renderInlineStyleSegment(s, i, next));
      i = next;
    }
  }
  return out.join('');
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isHorizontalRule(line) {
  const t = line.trim();
  if (t.length < 3) return false;
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(t);
}

function renderMarkdownBlocks(markdown, isRtl) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const toc = [];
  const parts = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const fence = trimmed.startsWith('~~~') ? '~~~' : '```';
      const lang = trimmed.slice(fence.length).trim().slice(0, 32);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const copyLabel = isRtl ? 'نسخ' : 'Copy';
      parts.push(
        `<div class="code-card"><div class="code-bar"><span class="code-lang">${escapeHtml(lang || 'code')}</span><button type="button" class="copy-btn" data-copy-btn>${escapeHtml(copyLabel)}</button></div><pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
      const id = `sec-${toc.length + 1}`;
      if (level <= 3) {
        toc.push({ id, level, text: headingText });
      }
      parts.push(`<h${level} id="${id}">${renderInlineMarkdown(headingText)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(trimmed)) {
      parts.push('<hr>');
      i += 1;
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !isTableSeparatorLine(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const headHtml = headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('');
      const bodyHtml = rows.map((row) => {
        const tds = headers.map((_, idx) => `<td>${renderInlineMarkdown(row[idx] ?? '')}</td>`).join('');
        return `<tr>${tds}</tr>`;
      }).join('');
      parts.push(`<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      parts.push(`<blockquote>${quoteLines.map((q) => `<p>${renderInlineMarkdown(q)}</p>`).join('')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^(?:[-*+]|•)\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^(?:[-*+]|•)\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^(?:[-*+]|•)\s+/, ''));
        i += 1;
      }
      parts.push(`<ul>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''));
        i += 1;
      }
      parts.push(`<ol>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur || cur.startsWith('```') || cur.startsWith('~~~') || /^(#{1,4})\s+/.test(cur)
        || isHorizontalRule(cur) || cur.startsWith('>') || /^(?:[-*+]|•)\s+/.test(cur) || /^\d+[.)]\s+/.test(cur)
        || (cur.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length) {
      parts.push(`<p>${renderInlineMarkdown(paraLines.join(' '))}</p>`);
    }
  }

  return { html: parts.join('\n'), toc };
}

export function buildOrganizedHtmlDocument({
  title = 'Report',
  markdownBody = '',
  sources = [],
  images = [],
  arabic = false,
  subtitle = '',
} = {}) {
  const safeTitle = String(title ?? '').trim() || 'Report';
  const safeSubtitle = String(subtitle ?? '').trim();
  const bodyText = String(markdownBody ?? '');
  const isRtl = Boolean(arabic) || isArabicDominant(`${safeTitle}\n${safeSubtitle}\n${bodyText}`);

  const { html: bodyHtml, toc } = renderMarkdownBlocks(bodyText, isRtl);

  const safeSources = (Array.isArray(sources) ? sources : [])
    .map((s) => {
      const url = sanitizeHref(s?.url);
      if (!url) return null;
      return {
        title: String(s?.title ?? '').trim() || url,
        url,
      };
    })
    .filter(Boolean);

  const safeImages = (Array.isArray(images) ? images : [])
    .map((img) => {
      const url = sanitizeHref(img?.url);
      if (!url) return null;
      const sourceUrl = sanitizeHref(img?.sourceUrl);
      return {
        url,
        title: String(img?.title ?? '').trim() || 'Image',
        sourceUrl,
      };
    })
    .filter(Boolean);

  const labels = isRtl
    ? {
        toc: 'فهرس المحتويات',
        sources: 'المصادر الموثّقة',
        gallery: 'معرض الصور',
        sourceLink: 'المصدر',
        printBtn: 'طباعة / حفظ PDF',
        themeBtn: 'تبديل المظهر',
        copied: 'تم النسخ',
      }
    : {
        toc: 'Table of Contents',
        sources: 'Verified Sources',
        gallery: 'Visual Gallery',
        sourceLink: 'Source',
        printBtn: 'Print / Save as PDF',
        themeBtn: 'Toggle Theme',
        copied: 'Copied',
      };

  const tocHtml = toc.length > 0
    ? `<nav class="toc" aria-label="${escapeHtml(labels.toc)}"><h2>${escapeHtml(labels.toc)}</h2><ul>${toc.map((item) => `<li class="toc-l${item.level}"><a href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`).join('')}</ul></nav>`
    : '';

  const imagesHtml = safeImages.length > 0
    ? `<section class="gallery"><h2>${escapeHtml(labels.gallery)}</h2><div class="gallery-grid">${safeImages.map((img) => `<figure class="img-card"><img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.title)}" loading="lazy" referrerpolicy="no-referrer"><figcaption>${escapeHtml(img.title)}${img.sourceUrl ? ` — <a href="${escapeHtml(img.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(labels.sourceLink)}</a>` : ''}</figcaption></figure>`).join('')}</div></section>`
    : '';

  const sourcesHtml = safeSources.length > 0
    ? `<section class="sources"><h2>${escapeHtml(labels.sources)}</h2><ol>${safeSources.map((src) => `<li><a href="${escapeHtml(src.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(src.title)}</a></li>`).join('')}</ol></section>`
    : '';

  const dirAttr = isRtl ? 'rtl' : 'ltr';
  const langAttr = isRtl ? 'ar' : 'en';
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const cspNonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');

  return `<!doctype html>
<html lang="${langAttr}" dir="${dirAttr}" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'nonce-${cspNonce}'; script-src 'nonce-${cspNonce}'; base-uri 'none'; form-action 'none';">
<title>${escapeHtml(safeTitle)}</title>
<style nonce="${cspNonce}">
:root {
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-2: #f1f5f9;
  --text: #0f172a;
  --muted: #475569;
  --border: #cbd5e1;
  --accent: #0284c7;
  --code-bg: #0f172a;
  --code-fg: #e2e8f0;
}
[data-theme="dark"] {
  --bg: #0b1120;
  --surface: #111827;
  --surface-2: #1e293b;
  --text: #f1f5f9;
  --muted: #94a3b8;
  --border: #334155;
  --accent: #38bdf8;
  --code-bg: #020617;
  --code-fg: #e2e8f0;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 16px 48px;
  background: var(--bg);
  color: var(--text);
  font-family: "Noto Sans Arabic", "Segoe UI", Tahoma, system-ui, -apple-system, BlinkMacSystemFont, Arial, sans-serif;
  line-height: 1.72;
  font-size: 16px;
}
.doc-shell {
  max-width: 880px;
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 28px 32px;
  box-shadow: 0 8px 30px rgba(15, 23, 42, 0.06);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: flex-end;
  margin-bottom: 18px;
}
.btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn-primary {
  background: var(--accent);
  color: #ffffff;
  border-color: var(--accent);
}
.doc-header h1 {
  margin: 0 0 6px;
  font-size: 1.9rem;
  line-height: 1.3;
}
.subtitle {
  margin: 0 0 20px;
  color: var(--muted);
  font-size: 0.98rem;
}
.toc {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 18px;
  margin: 18px 0 26px;
}
.toc h2 {
  margin: 0 0 8px;
  font-size: 1rem;
}
.toc ul {
  margin: 0;
  padding-inline-start: 20px;
}
.toc li { margin: 4px 0; }
.toc-l2 { padding-inline-start: 14px; }
.toc-l3 { padding-inline-start: 28px; font-size: 0.93em; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4 { margin-top: 1.5em; margin-bottom: 0.5em; line-height: 1.35; }
p { margin: 0 0 1em; }
ul, ol { margin: 0 0 1em; padding-inline-start: 24px; }
blockquote {
  margin: 14px 0;
  padding: 10px 16px;
  border-inline-start: 4px solid var(--accent);
  background: var(--surface-2);
  border-radius: 6px;
}
blockquote p:last-child { margin-bottom: 0; }
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--surface-2);
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 0.9em;
}
.code-card {
  margin: 14px 0;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--border);
  direction: ltr;
  text-align: left;
}
.code-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  background: var(--surface-2);
  padding: 6px 12px;
  font-size: 12px;
  color: var(--muted);
}
.copy-btn {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 6px;
  padding: 3px 10px;
  cursor: pointer;
  font-size: 12px;
}
.code-card pre {
  margin: 0;
  padding: 14px;
  background: var(--code-bg);
  color: var(--code-fg);
  overflow-x: auto;
  font-size: 13.5px;
  line-height: 1.5;
}
.code-card pre code { background: transparent; padding: 0; color: inherit; }
.table-wrap { overflow-x: auto; margin: 14px 0; }
table { width: 100%; border-collapse: collapse; font-size: 0.94rem; }
th, td { border: 1px solid var(--border); padding: 8px 10px; text-align: start; }
th { background: var(--surface-2); font-weight: 600; }
.gallery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px;
}
.img-card {
  margin: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  background: var(--surface-2);
}
.img-card img { width: 100%; height: 180px; object-fit: cover; display: block; }
.img-card figcaption { padding: 8px 10px; font-size: 0.85rem; color: var(--muted); }
.sources { margin-top: 28px; padding-top: 16px; border-top: 1px solid var(--border); }
@media print {
  body { background: #ffffff; color: #000000; padding: 0; }
  .toolbar, .copy-btn { display: none !important; }
  .doc-shell { border: none; box-shadow: none; padding: 0; max-width: 100%; }
  .code-card, .table-wrap, .img-card, blockquote { break-inside: avoid; }
}
</style>
</head>
<body>
<main class="doc-shell">
  <div class="toolbar">
    <button type="button" class="btn" id="themeToggle">${escapeHtml(labels.themeBtn)}</button>
    <button type="button" class="btn btn-primary" id="printPdfBtn">${escapeHtml(labels.printBtn)}</button>
  </div>
  <header class="doc-header">
    <h1>${escapeHtml(safeTitle)}</h1>
    ${safeSubtitle ? `<p class="subtitle">${escapeHtml(safeSubtitle)}</p>` : ''}
  </header>
  ${tocHtml}
  <article class="doc-body">
    ${bodyHtml}
  </article>
  ${imagesHtml}
  ${sourcesHtml}
</main>
<script nonce="${cspNonce}">
(function() {
  var root = document.documentElement;
  var themeBtn = document.getElementById('themeToggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function() {
      root.setAttribute('data-theme', root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });
  }
  var printBtn = document.getElementById('printPdfBtn');
  if (printBtn) {
    printBtn.addEventListener('click', function() { window.print(); });
  }
  var copiedLabel = ${JSON.stringify(labels.copied)};
  var copyBtns = document.querySelectorAll('[data-copy-btn]');
  for (var i = 0; i < copyBtns.length; i++) {
    copyBtns[i].addEventListener('click', function(ev) {
      var btn = ev.currentTarget;
      var card = btn.closest('.code-card');
      var codeEl = card ? card.querySelector('pre code') : null;
      if (!codeEl) return;
      var text = codeEl.textContent || '';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function() {
          var prev = btn.textContent;
          btn.textContent = copiedLabel;
          setTimeout(function() { btn.textContent = prev; }, 1200);
        }).catch(function() {});
      }
    });
  }
})();
</script>
</body>
</html>`;
}

function escapePdfString(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function toPdfAsciiLine(raw) {
  const normalized = String(raw ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\t/g, '  ');
  let out = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += normalized[i];
    } else if (code > 0x7e) {
      out += '?';
    }
  }
  return out;
}

function wrapPdfLines(rawText, maxCols = 84) {
  const lines = [];
  const rawLines = String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of rawLines) {
    const clean = toPdfAsciiLine(rawLine).trimEnd();
    if (!clean) {
      lines.push('');
      continue;
    }
    let remaining = clean;
    while (remaining.length > maxCols) {
      let cut = remaining.lastIndexOf(' ', maxCols);
      if (cut <= 0) cut = maxCols;
      lines.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining.length > 0) lines.push(remaining);
  }
  return lines;
}

export function buildSimplePdfBytes({ title = 'Document', text = '', sources = [] } = {}) {
  const safeTitle = String(title ?? '').trim() || 'Document';
  const body = String(text ?? '');
  const density = analyzeScriptDensity(`${safeTitle}\n${body}`);
  const totalLetters = density.arabic + density.latin + density.nonLatin;
  const preferHtmlForRtl = density.arabic >= 3
    || (density.nonLatin > 0 && totalLetters > 0 && density.nonLatin / totalLetters >= 0.2);

  const safeSources = (Array.isArray(sources) ? sources : [])
    .map((s) => {
      const url = sanitizeHref(s?.url);
      if (!url) return null;
      return { title: String(s?.title ?? '').trim() || url, url };
    })
    .filter(Boolean);

  const wrappedBody = wrapPdfLines(body, 84);
  const contentLines = [];
  if (preferHtmlForRtl) {
    contentLines.push({ text: '[Note: Arabic/RTL text is best viewed via the print-ready HTML file.]', bold: true });
    contentLines.push({ text: '', bold: false });
  }
  for (const ln of wrappedBody) {
    contentLines.push({ text: ln, bold: false });
  }
  if (safeSources.length > 0) {
    contentLines.push({ text: '', bold: false });
    contentLines.push({ text: 'Sources:', bold: true });
    for (let idx = 0; idx < safeSources.length; idx += 1) {
      const src = safeSources[idx];
      contentLines.push({
        text: `${idx + 1}. ${toPdfAsciiLine(src.title).slice(0, 48)} - ${src.url}`,
        bold: false,
        uri: src.url,
      });
    }
  }

  const LINES_PER_PAGE = 44;
  const pages = [];
  let cursor = 0;
  while (cursor < contentLines.length || pages.length === 0) {
    const capacity = pages.length === 0 ? LINES_PER_PAGE - 3 : LINES_PER_PAGE;
    pages.push(contentLines.slice(cursor, cursor + capacity));
    cursor += capacity;
    if (cursor >= contentLines.length) break;
  }

  const pageCount = pages.length;
  // Object numbering:
  // 1: Catalog
  // 2: Pages
  // 3: Font F1 (Helvetica)
  // 4: Font F2 (Helvetica-Bold)
  // Then per page p (0..pageCount-1): pageObjId, contentObjId, plus link annotObjIds
  const objects = [];
  const addObject = (id, bodyStrOrBytes) => {
    objects[id] = typeof bodyStrOrBytes === 'string' ? TEXT_ENCODER.encode(bodyStrOrBytes) : bodyStrOrBytes;
  };

  addObject(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  addObject(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  let nextId = 5;
  const pageIds = [];
  const asciiTitle = toPdfAsciiLine(safeTitle) || 'Document';

  for (let p = 0; p < pageCount; p += 1) {
    const pageObjId = nextId++;
    const contentObjId = nextId++;
    pageIds.push(pageObjId);

    const streamLines = [];
    const annotIds = [];
    let y = 788;

    if (p === 0) {
      streamLines.push('BT');
      streamLines.push('/F2 15 Tf');
      streamLines.push(`50 ${y} Td`);
      streamLines.push(`(${escapePdfString(asciiTitle.slice(0, 72))}) Tj`);
      streamLines.push('ET');
      y -= 28;
    }

    const pageEntries = pages[p];
    for (const entry of pageEntries) {
      if (entry.text) {
        streamLines.push('BT');
        streamLines.push(`${entry.bold ? '/F2' : '/F1'} 10.5 Tf`);
        streamLines.push(`50 ${y} Td`);
        streamLines.push(`(${escapePdfString(entry.text)}) Tj`);
        streamLines.push('ET');
        if (entry.uri) {
          const annotId = nextId++;
          annotIds.push(annotId);
          addObject(
            annotId,
            `<< /Type /Annot /Subtype /Link /Rect [50 ${y - 2} 545 ${y + 11}] /Border [0 0 0] /A << /S /URI /URI (${escapePdfString(entry.uri)}) >> >>`,
          );
        }
      }
      y -= 15;
    }

    // Footer page number
    streamLines.push('BT');
    streamLines.push('/F1 9 Tf');
    streamLines.push('265 32 Td');
    streamLines.push(`(${escapePdfString(`Page ${p + 1} / ${pageCount}`)}) Tj`);
    streamLines.push('ET');

    const streamText = `${streamLines.join('\n')}\n`;
    const streamBytes = TEXT_ENCODER.encode(streamText);
    const headerBytes = TEXT_ENCODER.encode(`<< /Length ${streamBytes.byteLength} >>\nstream\n`);
    const footerBytes = TEXT_ENCODER.encode('endstream');
    const contentBuf = new Uint8Array(headerBytes.byteLength + streamBytes.byteLength + footerBytes.byteLength);
    contentBuf.set(headerBytes, 0);
    contentBuf.set(streamBytes, headerBytes.byteLength);
    contentBuf.set(footerBytes, headerBytes.byteLength + streamBytes.byteLength);
    addObject(contentObjId, contentBuf);

    const annotsClause = annotIds.length > 0 ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]` : '';
    addObject(
      pageObjId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjId} 0 R${annotsClause} >>`,
    );
  }

  addObject(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  addObject(1, '<< /Type /Catalog /Pages 2 0 R >>');

  const chunks = [];
  let totalBytes = 0;
  const pushBytes = (u8) => {
    chunks.push(u8);
    totalBytes += u8.byteLength;
  };
  const pushText = (s) => pushBytes(TEXT_ENCODER.encode(s));

  pushText('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = new Array(nextId).fill(0);
  for (let id = 1; id < nextId; id += 1) {
    offsets[id] = totalBytes;
    pushText(`${id} 0 obj\n`);
    pushBytes(objects[id]);
    pushText('\nendobj\n');
  }

  const xrefOffset = totalBytes;
  pushText(`xref\n0 ${nextId}\n`);
  pushText('0000000000 65535 f \n');
  for (let id = 1; id < nextId; id += 1) {
    pushText(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  pushText(`trailer\n<< /Size ${nextId} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return { bytes: out, pageCount, preferHtmlForRtl };
}

const DOC_REQUEST_RE = /\b(?:pdf|html)\b|ملف\s*(?:pdf|html)/i;

export function shouldAutoDeliverDocument({ prompt = '', replyText = '', depthMode = 'balanced' } = {}) {
  if (depthMode === 'exact') return false;
  const text = String(replyText ?? '');
  const p = String(prompt ?? '');
  if (text.length >= 2800) return true;
  if (depthMode === 'document' && text.length >= 1400) return true;
  if (DOC_REQUEST_RE.test(p)) return true;
  return false;
}
