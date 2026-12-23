// Telegram presentation layer: internal status never reaches the user,
// markdown becomes Telegram HTML, Arabic lines get an RTL mark, and
// chunking never splits a tag/entity/surrogate pair.
import { stripForeignAuthorTags as stripTags, AUTHOR_TAG_DISPLAYS as AUTHORS } from './telegram-agents.mjs';
export const TELEGRAM_QUALITY_INSTRUCTION = [
  'Answer quality: reply directly and specifically in the user language; if the user writes Arabic, use clear Egyptian Arabic.',
  'Lead with the direct answer in the first sentence, then exact evidence (numbers, labels, dates) when present. No generic filler, no invented details, no internal status tags such as [Bridge succeeded], no internal reasoning or chain-of-thought, no repeated sentences, and never mention routing/providers unless asked.',
  'Use short paragraphs and simple **bold** headings or lists only when they help; formatting is rendered for Telegram.',
  'Conversation continuity: use the recent turns in this chat as context, resolve follow-ups/pronouns from them, and do not restart or re-ask what was already answered.',
].join(' ');

export const TELEGRAM_MEDIA_EXTRACTION_PROMPT = [
  'Read the attached media exactly. First extract every visible number, amount, percentage, date, label, title, and status word verbatim (keep currency/units); for dashboards/billing screenshots list each metric with its exact value.',
  'Then give a short structured summary and the concrete implication/next action. Mark anything cropped, blurred, or unreadable as unreadable — never guess or invent a value.',
  'Answer in the user language (Egyptian Arabic if Arabic), direct and specific, no generic filler.',
].join(' ');

const TAG_CORE = 'Bridge\\s+(?:succeeded|failed|retry scheduled)|(?:Cloud fallback|media_unreadable|link_unreadable):[^\\]]*';
const INTERNAL_TAG = new RegExp(`([ \\t]*)\\[(?:${TAG_CORE})\\]([ \\t]*)`, 'gi');
const INTERNAL_LINE = new RegExp(`^\\s*\\[(?:${TAG_CORE}|internal(?: reasoning)?|reasoning|chain[- ]of[- ]thought|thinking)\\]\\s*$`, 'i');
// Internal reasoning must never reach the user: tagged blocks anywhere,
// plus a leading reasoning section (header line until a blank line or
// an explicit answer marker). Bounded, deterministic, no provider call.
const REASONING_BLOCK = /<(think|thinking|reasoning|analysis|internal|chain_of_thought)>[\s\S]*?<\/\1>/gi;
const REASONING_OPEN = /<(?:think|thinking|reasoning|analysis|internal|chain_of_thought)>[\s\S]*$/i;

export function collapseDegenerateRepetition(text) {
  let out = String(text ?? '');
  // Same short phrase looped consecutively (>=4x) -> keep one copy.
  out = out.replace(/\b((?:[^\s]+\s+){2,7}[^\s]+?)(?:\s+\1\b){3,}/gi,
    (m, unit) => (new Set(unit.toLowerCase().split(/\s+/)).size >= 3 ? unit : m));
  // Consecutive duplicate sentences (>=3x) -> keep one.
  out = out.replace(/([^.!?\u061F\n]{4,}[.!?\u061F])(?:\s*\1){2,}/g, '$1');
  // Consecutive duplicate lines (>=3x) -> keep one; 2x may be emphasis.
  const lines = out.split('\n');
  const kept = [];
  for (const line of lines) {
    const norm = line.trim().toLowerCase();
    const prev = kept.filter((l) => l.trim()).slice(-2).map((l) => l.trim().toLowerCase());
    if (norm && prev.length === 2 && prev[0] === norm && prev[1] === norm) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export function stripInternalTelegramTags(text) {
  let out = String(text ?? '').replace(/\r\n?/g, '\n');
  out = out.replace(REASONING_BLOCK, '\n').replace(REASONING_OPEN, '');
  out = out.split('\n').filter((line) => !INTERNAL_LINE.test(line)).join('\n');
  out = out.replace(INTERNAL_TAG, (m, a, b, i, s) => (i && s[i - 1] !== '\n' && s[i + m.length] && s[i + m.length] !== '\n' && a && b ? ' ' : ''));
  // Leading reasoning section: drop until blank line / answer marker.
  out = out.replace(/^\s*(?:internal reasoning|reasoning|chain[- ]of[- ]thought|thinking|analysis)\s*:[^\n]*(?:\n(?!\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)[^\n]*)*?(?=\n\s*\n|\n\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:|$)/i, '');
  out = out.replace(/^\s*(?:answer|final answer)\s*:\s*/i, '');
  return collapseDegenerateRepetition(out).replace(/\n{3,}/g, '\n\n').trim();
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inlineHtml(line) {
  line = line.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''); // wave-0040 placeholder collision
  // Tokenize code/links first so their contents are never re-formatted.
  const tokens = [];
  let s = line.replace(/`([^`\n]+)`/g, (_, c) => { tokens.push(`<code>${escapeHtml(c)}</code>`); return `\u0001${tokens.length - 1}\u0002`; });
  // Expand-0243: URLs with balanced parens (wiki-style) were cut at
  // the first ')', truncating href and leaking a stray paren.
  s = s.replace(/\[([^\]\n]+)\]\((https:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g, (_, t, u) => {
    tokens.push(`<a href="${escapeHtml(u).replace(/"/g, '&quot;')}">${escapeHtml(t)}</a>`);
    return `\u0001${tokens.length - 1}\u0002`;
  });
  // Expand-0243: backslash-escaped markers are literal text, not
  // formatting (\*not italic\* rendered italic with backslashes).
  const literals = [];
  s = s.replace(/\\([*_~`])/g, (_, c) => { literals.push(escapeHtml(c)); return `\u0003${literals.length - 1}\u0004`; });
  s = escapeHtml(s);
  // Expand-0243: nested **bold *italic* end** left raw ** because the
  // bold body forbade '*'; allow single-star spans inside bold.
  s = s.replace(/\*\*((?:[^*\n]|\*[^*\n]+\*)+)\*\*/g, '<b>$1</b>');
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  // Intraword stars are math/globs (2*3*4), not italic: require a
  // non-word boundary before the opener and after the closer.
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, '$1<i>$2</i>');
  s = s.replace(/(^|[^_\w])_([^_\n]+)_(?![\w_])/g, '$1<i>$2</i>');
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  s = s.replace(/\u0003(\d+)\u0004/g, (_, i) => literals[Number(i)]);
  return s.replace(/\u0001(\d+)\u0002/g, (_, i) => tokens[Number(i)]);
}

export function markdownToTelegramHtml(text) {
  const lines = stripInternalTelegramTags(text).split('\n');
  const out = [];
  let inFence = false;
  let fenceBuf = [];
  const flushFence = () => { out.push(`<pre>${escapeHtml(fenceBuf.join('\n'))}</pre>`); fenceBuf = []; };
  for (const raw of lines) {
    if (/^\s*```/.test(raw)) {
      if (inFence) { flushFence(); inFence = false; } else inFence = true;
      continue;
    }
    if (inFence) { fenceBuf.push(raw); continue; }
    let line = raw.trimEnd();
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    if (heading) line = `**${heading[1]}**`;
    line = line.replace(/^\s*[-*+]\s+/, '• ');
    let html = inlineHtml(line);
    // RTL: mark Arabic-leading lines so embedded Latin/numbers order sanely.
    if (/^[\s•\d.)-]*[\u0600-\u06FF]/.test(line) && line.trim()) html = `\u200F${html}`;
    out.push(html);
  }
  if (inFence) flushFence();
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function telegramHtmlToPlain(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:b|i|s|u|code|pre|a)(?:\s[^>]*)?>/gi, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\u200F/g, '');
}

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
    if (cut > 1 && /[\uD800-\uDBFF]/.test(s[cut - 1])) cut -= 1;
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
      if (cut > 1 && /[\uD800-\uDBFF]/.test(line[cut - 1])) cut -= 1;
      if (cut <= 0) {
        // Expand-0144: the line starts with a tag longer than a whole
        // chunk (e.g. a huge link href). Cutting at 0 looped forever;
        // drop the oversized tag (its text and stray closer are kept
        // valid by balanceTelegramChunk) and continue.
        const tagEnd = line.indexOf('>');
        if (line.startsWith('<') && tagEnd >= 0) { line = line.slice(tagEnd + 1); continue; }
        cut = maxChars - 16;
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
    if (cut > 1 && /[\uD800-\uDBFF]/.test(bounded[i][cut - 1])) cut -= 1;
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

export function formatTelegramChunks(text,{author=null,maxChars=3500,maxChunks=6}={}) {
  let clean=stripTags(stripInternalTelegramTags(text),author)||'(no text output)';
  if(author&&AUTHORS.includes(author)&&!clean.startsWith(`[${author}]`))clean=`[${author}]\n${clean}`;
  return splitTelegramHtml(markdownToTelegramHtml(clean), maxChars, maxChunks);
}
