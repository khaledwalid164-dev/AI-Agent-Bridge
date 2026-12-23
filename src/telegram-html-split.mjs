// Expand-0144 + B30: Telegram HTML balancing and chunk splitting with explicit
// truncation detection, resume offset, and non-enumerable metadata.
// Extracted from src/telegram-format.mjs to stay under the 0243 line/byte ratchet.

// Expand-0144: every emitted chunk must be valid Telegram HTML on its
// own. A long single-line <b>/<code>/<a> span split across chunks left
// an unclosed opener in one chunk and a stray closer in the next
// (Telegram rejects the whole message), and a tag longer than a chunk
// (huge href) made the cut land at 0, looping forever. Balance each
// chunk: drop stray closers and trailing partial tag/entity, append
// closers for open tags, truncating content first to stay in budget.
function balanceTelegramChunk(chunk, maxChars) {
  let s = chunk.replace(/<[^>]*$/, '').replace(/&[a-z]*$/i, '');
  const stack = [];
  s = s.replace(/<(\/?)(b|i|s|u|code|pre|a)(?:\s[^>]*)?>/gi, (tag, slash, name) => {
    const n = name.toLowerCase();
    if (!slash) { stack.push(n); return tag; }
    const at = stack.lastIndexOf(n);
    if (at === -1) return ''; // stray closer from a split span
    stack.splice(at, 1);
    return tag;
  });
  const closers = stack.reverse().map((n) => `</${n}>`).join('');
  if (s.length + closers.length > maxChars) {
    let cut = maxChars - closers.length - 1;
    const lt = s.lastIndexOf('<', cut); const gt = s.lastIndexOf('>', cut);
    if (lt > gt) cut = lt;
    const amp = s.lastIndexOf('&', cut); const semi = s.lastIndexOf(';', cut);
    if (amp > semi && cut - amp < 10) cut = amp;
    if (cut > 0 && /[\uD800-\uDBFF]/.test(s[cut - 1])) cut -= 1;
    s = `${s.slice(0, Math.max(cut, 0))}…`;
    // Truncation may have removed a closer balanced above; re-balance
    // the shortened body once (closers then fit by construction).
    return balanceTelegramChunk(s, maxChars);
  }
  return s + closers;
}

// Split rendered HTML on line boundaries; a single over-long line is cut
// at a space outside any tag/entity. <pre> blocks close/reopen per chunk.
// B30: Explicitly detects truncation when maxChunks caps output, appends
// a truncation marker, and attaches non-enumerable resume metadata.
export function splitTelegramHtmlWithMeta(html, maxChars = 3500, maxChunks = 6) {
  const source = String(html ?? '');
  const lines = source.split('\n');
  const chunks = [];
  let cur = '';
  let inPre = false;
  let truncated = false;
  let resumeOffset = null;
  let lineOffset = 0;
  const push = () => { if (cur) chunks.push(inPre ? `${cur}</pre>` : cur); cur = inPre ? '<pre>' : ''; };
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    let line = lines[lineIdx];
    const lineStart = lineOffset;
    lineOffset += line.length + (lineIdx < lines.length - 1 ? 1 : 0);
    // Expand-0144: a <pre> opened on this same over-long line must be
    // known before splitting, or the first chunk ships unclosed.
    if ((line.match(/<pre>/g) || []).length > (line.match(/<\/pre>/g) || []).length) inPre = true;
    while (line.length > maxChars - 16) {
      let cut = line.lastIndexOf(' ', maxChars - 16);
      if (cut < maxChars / 3) cut = maxChars - 16;
      // Never cut inside a tag or entity.
      const lt = line.lastIndexOf('<', cut); const gt = line.lastIndexOf('>', cut);
      if (lt > gt) cut = lt;
      const amp = line.lastIndexOf('&', cut); const semi = line.lastIndexOf(';', cut);
      if (amp > semi && cut - amp < 10) cut = amp;
      if (cut > 0 && /[\uD800-\uDBFF]/.test(line[cut - 1])) cut -= 1;
      if (cut <= 0) {
        // Expand-0144: the line starts with a tag longer than a whole
        // chunk (e.g. a huge link href). Cutting at 0 looped forever;
        // drop the oversized tag (its text and stray closer are kept
        // valid by balanceTelegramChunk) and continue.
        const tagEnd = line.indexOf('>');
        if (line.startsWith('<') && tagEnd >= 0) { line = line.slice(tagEnd + 1); continue; }
        cut = maxChars - 16;
        if (cut > 0 && /[\uD800-\uDBFF]/.test(line[cut - 1])) cut -= 1;
        if (cut <= 0) cut = /[\uD800-\uDBFF]/.test(line[0]) && line.length >= 2 ? 2 : 1;
      }
      const part = line.slice(0, cut);
      if (cur && cur.length + part.length + 1 > maxChars) push();
      cur = cur ? `${cur}\n${part}` : part;
      push();
      line = line.slice(cut).trimStart();
      if (chunks.length >= maxChunks - 1) {
        truncated = line.length > maxChars || lineIdx < lines.length - 1;
        break;
      }
    }
    const opens = (line.match(/<pre>/g) || []).length;
    const closes = (line.match(/<\/pre>/g) || []).length;
    if (cur && cur.length + line.length + 2 > maxChars) { cur += '\n'; push(); }
    cur = cur ? `${cur}\n${line}` : line;
    if (opens > closes) inPre = true;
    if (closes > opens) inPre = false;
    if (chunks.length >= maxChunks - 1 && cur.length > maxChars) {
      truncated = true;
      resumeOffset = lineStart + Math.min(line.length, Math.max(0, maxChars - 1));
      break;
    }
    if (chunks.length >= maxChunks) {
      truncated = true;
      resumeOffset = lineStart;
      break;
    }
  }
  if (cur && cur !== '<pre>') chunks.push(inPre && !cur.endsWith('</pre>') ? `${cur}</pre>` : cur);
  if (chunks.length > maxChunks) {
    truncated = true;
    if (resumeOffset === null) resumeOffset = chunks.slice(0, maxChunks).reduce((sum, c) => sum + c.length, 0);
  }
  const bounded = chunks.slice(0, maxChunks);
  // wave-0040: the remainder path above can append ONE oversized final
  // chunk (chunks.length === maxChunks, never >), which Telegram
  // rejects (>4096) after earlier chunks already sent. Cap EVERY
  // chunk, with an explicit truncation marker on the last one.
  for (let i = 0; i < bounded.length; i += 1) {
    if (bounded[i].length <= maxChars) continue;
    truncated = true;
    const close = bounded[i].includes('<pre>') && !bounded[i].endsWith('</pre>') ? '</pre>' : '';
    let cut = maxChars - 1 - close.length;
    const lt = bounded[i].lastIndexOf('<', cut); const gt = bounded[i].lastIndexOf('>', cut);
    if (lt > gt) cut = lt;
    const amp = bounded[i].lastIndexOf('&', cut); const semi = bounded[i].lastIndexOf(';', cut);
    if (amp > semi && cut - amp < 10) cut = amp;
    if (cut > 0 && /[\uD800-\uDBFF]/.test(bounded[i][cut - 1])) cut -= 1;
    bounded[i] = `${bounded[i].slice(0, cut)}…${close}`;
  }
  for (let i = 0; i < bounded.length; i += 1) bounded[i] = balanceTelegramChunk(bounded[i], maxChars);
  // B30: Guarantee an explicit visible truncation marker on the final chunk whenever content was dropped.
  if (truncated && bounded.length > 0) {
    const lastIdx = bounded.length - 1;
    if (!bounded[lastIdx].includes('…')) {
      const candidate = `${bounded[lastIdx]}…`;
      bounded[lastIdx] = balanceTelegramChunk(candidate, maxChars);
    }
  }
  const finalChunks = bounded.length ? bounded : [''];
  const omittedChars = truncated ? Math.max(1, source.length - (resumeOffset ?? finalChunks.reduce((n, c) => n + c.length, 0))) : 0;
  Object.defineProperties(finalChunks, {
    truncated: { value: truncated, enumerable: false },
    resumeOffset: { value: truncated ? (resumeOffset ?? source.length - omittedChars) : null, enumerable: false },
    omittedChars: { value: omittedChars, enumerable: false },
  });
  return {
    chunks: finalChunks,
    truncated,
    resumeOffset: finalChunks.resumeOffset,
    omittedChars,
  };
}

export function splitTelegramHtml(html, maxChars = 3500, maxChunks = 6) {
  return splitTelegramHtmlWithMeta(html, maxChars, maxChunks).chunks;
}
