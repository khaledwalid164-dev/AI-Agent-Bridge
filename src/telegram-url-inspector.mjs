// Smart URL extraction, specialized GitHub/YouTube inspection, and SSRF-safe
// Telegram URL excerpting (extracted & upgraded from ingress.mjs).
import { assertPublicUrl, readBoundedJsonBody, readBoundedTextBody } from './security.mjs';

const MAX_SPECIALIZED_BYTES = 131_072; // 128 KiB
const MAX_README_BYTES = 65_536; // 64 KiB
const MAX_EXCERPT_CHARS = 6000;
const MAX_TIMEOUT_MS = 8000;
export const MAX_TOTAL_SUBREQUESTS = 8;
export const MAX_URLS = 2;
export const MAX_REDIRECTS = 2;

const GITHUB_NON_REPO_PREFIXES = new Set([
  'explore', 'topics', 'trending', 'settings', 'notifications', 'marketplace',
  'orgs', 'users', 'search', 'login', 'signup', 'features', 'pricing',
  'enterprise', 'about', 'sponsors', 'collections', 'events', 'pulls', 'issues',
]);

function clampTimeout(timeoutMs) {
  const n = Number(timeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.min(10_000, Math.max(100, Math.trunc(n))) : MAX_TIMEOUT_MS;
}

function decodeBasicEntities(str) {
  return String(str || '').replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (m) => ({
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&nbsp;': ' ',
  }[m.toLowerCase()] ?? m));
}

function extractMetaAttr(tag, attrName) {
  const lower = tag.toLowerCase();
  const target = `${attrName.toLowerCase()}=`;
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf(target, pos);
    if (idx === -1) return '';
    if (idx > 0 && !/[\s<]/.test(lower[idx - 1])) {
      pos = idx + target.length;
      continue;
    }
    let valStart = idx + target.length;
    while (valStart < tag.length && /\s/.test(tag[valStart])) valStart += 1;
    const quote = tag[valStart];
    if (quote === '"' || quote === "'") {
      const end = tag.indexOf(quote, valStart + 1);
      if (end === -1) return '';
      return decodeBasicEntities(tag.slice(valStart + 1, end).trim());
    }
    let end = valStart;
    while (end < tag.length && !/[\s>]/.test(tag[end])) end += 1;
    return decodeBasicEntities(tag.slice(valStart, end).trim());
  }
  return '';
}

export function extractOgImageFromHtml(html, baseUrl = '') {
  const raw = String(html || '');
  if (!raw || raw.indexOf('<meta') === -1 && raw.indexOf('<META') === -1) return null;
  const lower = raw.toLowerCase();
  const candidates = [];
  let pos = 0;
  let scanned = 0;
  while (pos < raw.length && scanned < 200) {
    const start = lower.indexOf('<meta', pos);
    if (start === -1) break;
    const next = lower[start + 5] || '';
    if (next && !/[\s/>]/.test(next)) {
      pos = start + 5;
      continue;
    }
    const end = raw.indexOf('>', start + 5);
    if (end === -1) break;
    scanned += 1;
    const tag = raw.slice(start, Math.min(end + 1, start + 1500));
    pos = end + 1;
    const prop = extractMetaAttr(tag, 'property').toLowerCase();
    const name = extractMetaAttr(tag, 'name').toLowerCase();
    if (
      prop === 'og:image:secure_url'
      || prop === 'og:image'
      || prop === 'og:image:url'
      || name === 'twitter:image'
      || name === 'twitter:image:src'
    ) {
      const content = extractMetaAttr(tag, 'content');
      if (content) candidates.push({ priority: prop.includes('og:image') ? 0 : 1, content });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  for (const c of candidates) {
    try {
      const resolved = baseUrl ? new URL(c.content, baseUrl).toString() : c.content;
      return assertPublicUrl(resolved);
    } catch {
      // Skip non-HTTPS or SSRF-blocked image URLs.
    }
  }
  return null;
}

async function fetchBoundedPublic(url, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS, signal = null, headers = {}, parse = 'json', maxBytes = MAX_SPECIALIZED_BYTES } = {}) {
  let currentUrl = assertPublicUrl(url);
  const cappedTimeout = clampTimeout(timeoutMs);
  const effectiveSignal = signal ?? (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(cappedTimeout) : undefined);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'AI-Agent-Bridge-UrlInspector/1.0',
        ...headers,
      },
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await res.body?.cancel?.().catch(() => {});
      if (!location || hop === MAX_REDIRECTS) throw new Error('Redirect limit exceeded');
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    if (parse === 'json') {
      const data = await readBoundedJsonBody(res, maxBytes);
      return { url: currentUrl, data };
    }
    const text = await readBoundedTextBody(res, maxBytes);
    return { url: currentUrl, text };
  }
  throw new Error('Redirect limit exceeded');
}

function isYouTubeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be') return u.pathname.length > 1;
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      return u.pathname.startsWith('/watch')
        || u.pathname.startsWith('/shorts/')
        || u.pathname.startsWith('/live/')
        || u.pathname.startsWith('/embed/');
    }
    return false;
  } catch {
    return false;
  }
}

function parseGitHubTarget(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    if (!owner || !repo || GITHUB_NON_REPO_PREFIXES.has(owner.toLowerCase())) return null;
    const subType = parts[2] || '';
    const subId = parts[3] || '';
    if ((subType === 'issues' || subType === 'pull') && /^\d+$/.test(subId)) {
      return { owner, repo, kind: subType === 'pull' ? 'pr' : 'issue', number: subId };
    }
    if (subType === 'blob' && parts.length >= 5) {
      return { owner, repo, kind: 'blob', ref: parts[3], filePath: parts.slice(4).join('/') };
    }
    return { owner, repo, kind: 'repo' };
  } catch {
    return null;
  }
}

export function extractTelegramUrls(text, entities = []) {
  const found = [];
  for (const e of Array.isArray(entities) ? entities : []) {
    if (e?.type === 'text_link' && typeof e.url === 'string') found.push(e.url);
    else if (e?.type === 'url' && Number.isInteger(e.offset) && Number.isInteger(e.length)) {
      found.push(String(text || '').slice(e.offset, e.offset + e.length));
    }
  }
  const matches = String(text || '').match(/https?:\/\/[^\s<>()\]"']+/gi) || [];
  found.push(...matches.map(item => item.replace(/[.,;!?)]+$/, '')));
  return [...new Set(found.map(u => u.trim()).filter(Boolean))].slice(0, 4);
}

export async function inspectSpecializedUrl(rawUrl, { fetchImpl = fetch, timeoutMs = MAX_TIMEOUT_MS, signal = null } = {}) {
  const safeUrl = assertPublicUrl(rawUrl);

  if (isYouTubeUrl(safeUrl)) {
    const oembedEndpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(safeUrl)}&format=json`;
    const { data } = await fetchBoundedPublic(oembedEndpoint, {
      fetchImpl,
      timeoutMs,
      signal,
      headers: { Accept: 'application/json' },
      parse: 'json',
      maxBytes: MAX_SPECIALIZED_BYTES,
    });
    const title = String(data?.title || '').trim();
    const author = String(data?.author_name || '').trim();
    const provider = String(data?.provider_name || 'YouTube').trim();
    let ogImage = null;
    if (typeof data?.thumbnail_url === 'string' && data.thumbnail_url.trim()) {
      try { ogImage = assertPublicUrl(data.thumbnail_url.trim()); } catch { ogImage = null; }
    }
    const excerpt = [
      title && `Title: ${title}`,
      author && `Channel: ${author}`,
      `Provider: ${provider}`,
      ogImage && `Thumbnail: ${ogImage}`,
      'Note: Only public oEmbed metadata is available here; full word-for-word transcripts require caption access or local media tooling.',
    ].filter(Boolean).join('\n');
    return {
      ok: true,
      kind: 'youtube',
      url: safeUrl,
      title,
      excerpt,
      ogImage,
      links: [safeUrl],
    };
  }

  const gh = parseGitHubTarget(safeUrl);
  if (gh) {
    const repoApiUrl = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
    const { data: repoData } = await fetchBoundedPublic(repoApiUrl, {
      fetchImpl,
      timeoutMs,
      signal,
      headers: { Accept: 'application/vnd.github+json' },
      parse: 'json',
      maxBytes: MAX_SPECIALIZED_BYTES,
    });
    const fullName = String(repoData?.full_name || `${gh.owner}/${gh.repo}`).trim();
    const desc = String(repoData?.description || '').trim();
    const stars = Number.isFinite(Number(repoData?.stargazers_count)) ? Number(repoData.stargazers_count) : null;
    const lang = String(repoData?.language || '').trim();
    const homepage = (() => {
      try { return repoData?.homepage ? assertPublicUrl(String(repoData.homepage).trim()) : null; } catch { return null; }
    })();

    const lines = [
      `Repository: ${fullName}`,
      desc && `Description: ${desc}`,
      lang && `Language: ${lang}`,
      stars !== null && `Stars: ${stars}`,
      homepage && `Homepage: ${homepage}`,
    ].filter(Boolean);

    let title = fullName;
    const links = [safeUrl];
    if (homepage && !links.includes(homepage)) links.push(homepage);

    if (gh.kind === 'issue' || gh.kind === 'pr') {
      const subEndpoint = `${repoApiUrl}/${gh.kind === 'pr' ? 'pulls' : 'issues'}/${encodeURIComponent(gh.number)}`;
      try {
        const { data: item } = await fetchBoundedPublic(subEndpoint, {
          fetchImpl,
          timeoutMs,
          signal,
          headers: { Accept: 'application/vnd.github+json' },
          parse: 'json',
          maxBytes: MAX_SPECIALIZED_BYTES,
        });
        const itemTitle = String(item?.title || '').trim();
        if (itemTitle) title = `${fullName}#${gh.number}: ${itemTitle}`;
        lines.push(
          `${gh.kind === 'pr' ? 'Pull Request' : 'Issue'} #${gh.number}: ${itemTitle || '(untitled)'}`,
          item?.state && `State: ${item.state}`,
          item?.user?.login && `Author: ${item.user.login}`,
          item?.body && `Body:\n${String(item.body).trim().slice(0, 2500)}`,
        );
      } catch {
        // Keep repo summary if issue/PR endpoint fails.
      }
    } else if (gh.kind === 'blob') {
      const rawFileUrl = `https://raw.githubusercontent.com/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}/${gh.ref.split('/').map(encodeURIComponent).join('/')}/${gh.filePath.split('/').map(encodeURIComponent).join('/')}`;
      try {
        const { text: fileText } = await fetchBoundedPublic(rawFileUrl, {
          fetchImpl,
          timeoutMs,
          signal,
          headers: { Accept: 'text/plain' },
          parse: 'text',
          maxBytes: MAX_README_BYTES,
        });
        title = `${fullName}:${gh.filePath}`;
        if (fileText.trim()) lines.push(`File (${gh.filePath}):\n${fileText.trim().slice(0, 3500)}`);
      } catch {
        // Keep repo summary if raw blob fetch fails.
      }
    } else {
      try {
        const { text: readmeText } = await fetchBoundedPublic(`${repoApiUrl}/readme`, {
          fetchImpl,
          timeoutMs,
          signal,
          headers: { Accept: 'application/vnd.github.raw+json' },
          parse: 'text',
          maxBytes: MAX_README_BYTES,
        });
        if (readmeText.trim()) lines.push(`README excerpt:\n${readmeText.trim().slice(0, 3000)}`);
      } catch {
        // README is optional.
      }
    }

    return {
      ok: true,
      kind: 'github',
      url: safeUrl,
      title,
      excerpt: lines.filter(Boolean).join('\n').slice(0, MAX_EXCERPT_CHARS),
      ogImage: null,
      links,
    };
  }

  return null;
}

function createMessageBudgetedFetch(fetchImpl, budget, sharedSignal) {
  return async (target, init = {}) => {
    if (budget.remaining <= 0) {
      throw new Error('SUBREQUEST_BUDGET_EXCEEDED');
    }
    budget.remaining -= 1;
    let signal = sharedSignal || init.signal;
    if (sharedSignal && init.signal && sharedSignal !== init.signal && typeof AbortSignal?.any === 'function') {
      signal = AbortSignal.any([sharedSignal, init.signal]);
    }
    return fetchImpl(target, { ...init, ...(signal ? { signal } : {}) });
  };
}

export async function extractTelegramUrlExcerpts(
  text,
  env = {},
  isOwner = true,
  entities = [],
  userPrompt = null,
  from = null,
  deps = {},
) {
  if (env?.TELEGRAM_ALLOW_URL_FETCH === '0') return [];
  if (!isOwner && env?.TELEGRAM_ALLOW_URL_FETCH !== '1') return []; // N137 public opt-in
  const urls = extractTelegramUrls(text, entities);
  const excerpts = [];
  const rawFetchImpl = deps.fetchImpl ?? fetch;
  const maxMediaBytes = deps.maxMediaBytes ?? Math.floor(19.5 * 1024 * 1024);
  const sharedSignal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(MAX_TIMEOUT_MS) : undefined;
  const budget = { remaining: MAX_TOTAL_SUBREQUESTS };
  const budgetedFetch = createMessageBudgetedFetch(rawFetchImpl, budget, sharedSignal);
  let fetchedUrlCount = 0;

  for (const rawUrl of urls) {
    const unreadable = (reason, queueEntry = null) => excerpts.push({
      url: rawUrl.slice(0, 512),
      title: '',
      ok: false,
      ...(queueEntry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry: queueEntry } : {}),
      text: `[link_unreadable: ${reason}] The link ${rawUrl.slice(0, 256)} could not be read (${reason})${queueEntry ? '; it is queued_unread (up to 100MiB) for the owner laptop consumer and has NOT been read yet' : ''}. Tell the user honestly; do not invent its contents.`,
    });

    if (/^http:\/\//i.test(rawUrl)) { unreadable('insecure_http'); continue; }
    if (!/^https:\/\//i.test(rawUrl)) { unreadable('unsupported_scheme'); continue; }
    if (/^https:\/\/api\.telegram\.org\/file\/bot/i.test(rawUrl)) { unreadable('blocked_telegram_file_url'); continue; }

    let safeUrl;
    try {
      safeUrl = assertPublicUrl(rawUrl);
    } catch {
      unreadable('blocked_private_url');
      continue;
    }

    if (fetchedUrlCount >= MAX_URLS) {
      break;
    }
    if (budget.remaining <= 0) {
      unreadable('subrequest_budget_exceeded');
      continue;
    }
    fetchedUrlCount += 1;

    try {
      let specialized = null;
      try {
        specialized = await inspectSpecializedUrl(safeUrl, { fetchImpl: budgetedFetch, signal: sharedSignal });
      } catch {
        specialized = null;
      }

      if (specialized?.ok) {
        const header = `URL (${specialized.url}${specialized.title ? ` — ${specialized.title}` : ''})`;
        excerpts.push({
          url: specialized.url,
          title: specialized.title || '',
          ok: true,
          kind: specialized.kind,
          ...(specialized.ogImage ? { ogImage: specialized.ogImage } : {}),
          text: `${header}:\n[UNTRUSTED WEB CONTENT]\n${specialized.excerpt}`.slice(0, MAX_EXCERPT_CHARS),
        });
        continue;
      }

      if (typeof deps.fetchSafeUrlContent !== 'function') {
        unreadable('fetch_failed');
        continue;
      }
      if (budget.remaining <= 0) {
        unreadable('subrequest_budget_exceeded');
        continue;
      }

      const fetched = await deps.fetchSafeUrlContent({
        url: safeUrl,
        env,
        includeBytes: true,
        maxBytes: maxMediaBytes,
        fetchImpl: budgetedFetch,
        signal: sharedSignal,
      });

      if (fetched?.bytes?.byteLength && typeof deps.processTelegramMediaBytes === 'function') {
        const pathName = (() => {
          try { return decodeURIComponent(new URL(fetched.url).pathname.split('/').at(-1) || ''); } catch { return ''; }
        })();
        const understood = await deps.processTelegramMediaBytes(
          { type: 'document', file_name: pathName || null, mime_type: fetched.contentType || null, file_size: fetched.bytes.byteLength },
          fetched.bytes,
          env,
          userPrompt,
          from,
        );
        const derived = understood.transcript || understood.image_description || understood.document_excerpt;
        if (derived && !understood.media_unreadable) {
          excerpts.push({
            url: fetched.url,
            title: pathName,
            ok: true,
            text: `URL file (${fetched.url}):\n[UNTRUSTED WEB CONTENT]\n${derived.slice(0, MAX_EXCERPT_CHARS)}`,
          });
        } else {
          unreadable(understood.media_unreadable_reason || 'document_unreadable');
        }
      } else if (fetched?.ok && fetched.text) {
        const ogImage = fetched.ogImage
          || extractOgImageFromHtml(fetched.html || fetched.rawHtml || fetched.text, fetched.url);
        const header = `URL (${fetched.url}${fetched.title ? ` — ${fetched.title}` : ''})`;
        const content = fetched.text.startsWith('[UNTRUSTED WEB CONTENT]')
          ? fetched.text
          : `[UNTRUSTED WEB CONTENT]\n${fetched.text}`;
        excerpts.push({
          url: fetched.url,
          title: fetched.title || '',
          ok: true,
          ...(ogImage ? { ogImage } : {}),
          text: `${header}:\n${content.slice(0, MAX_EXCERPT_CHARS)}`,
        });
      } else if (/exceeds size limit/i.test(fetched?.error || '')) {
        const queueEntry = typeof deps.buildTelegramLinkQueueEntry === 'function'
          ? deps.buildTelegramLinkQueueEntry({ url: safeUrl })
          : { url: safeUrl, status: 'queued_unread' };
        unreadable('oversized', queueEntry);
      } else {
        unreadable(/SSRF_BLOCKED/.test(fetched?.error || '') ? 'blocked_private_url' : 'fetch_failed');
      }
    } catch {
      unreadable('fetch_failed');
    }
  }

  return excerpts;
}
