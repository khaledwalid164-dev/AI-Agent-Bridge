// Telegram presentation layer: internal status never reaches the user,
// markdown becomes Telegram HTML, Arabic lines get an RTL mark, and
// chunking never splits a tag/entity/surrogate pair.
import { stripForeignAuthorTags as stripTags, AUTHOR_TAG_DISPLAYS as AUTHORS } from './telegram-agents.mjs';
import { splitTelegramHtml, splitTelegramHtmlWithMeta } from './telegram-html-split.mjs';
export { splitTelegramHtml, splitTelegramHtmlWithMeta };
export const TELEGRAM_QUALITY_INSTRUCTION = [
  'Answer quality: reply naturally and directly in the user language; if the user writes Arabic, use clear, natural Egyptian Arabic.',
  'Lead with the direct answer in the first sentence, then exact evidence (numbers, labels, dates) when present. Zero robotic filler, no invented details, no internal tags like [Bridge succeeded] or [LLM Mesh], no routing or provider jargon unless asked, no internal reasoning, and no repeated sentences.',
  'Use short paragraphs and crisp Markdown (**bold** headings, concise bullets, `code` when helpful) tailored for Telegram.',
  'Write arithmetic as plain text with readable operators. Apply every requested step in order, including fixed fees after a discount, and check the final total. For a follow-up calculation, use the preceding answer and the new operation.',
  'Use plain text or Unicode for formulas because Telegram does not render TeX. Cite only checked sources and omit invented links.',
  'Conversation continuity: use the recent turns in this chat as context, resolve follow-ups/pronouns from them, and do not restart or re-ask what was already answered.',
  'Bot capabilities include /image (/draw), /voice (/tts), /file (/doc), /council, /deep, /profile, /remember, and media analysis up to 19.5 MiB. Report when a capability is unavailable and never falsely claim that an attachment was created.',
].join(' ');

export const TELEGRAM_MEDIA_EXTRACTION_PROMPT = [
  'Read the attached media exactly. First extract every visible number, amount, percentage, date, label, title, and status word verbatim (keep currency/units); for dashboards/billing screenshots list each metric with its exact value.',
  'Then give a short structured summary and the concrete implication/next action. Mark anything cropped, blurred, or unreadable as unreadable — never guess or invent a value.',
  'Answer in the user language (Egyptian Arabic if Arabic), direct and specific, no generic filler.',
].join(' ');

const TAG_CORE = 'Bridge\\s+(?:succeeded|failed|retry scheduled)|LLM\\s+Mesh|(?:Cloud fallback|media_unreadable|link_unreadable):[^\\]]*';
const INTERNAL_TAG = new RegExp(`([ \\t]*)\\[(?:${TAG_CORE})\\]([ \\t]*)`, 'gi');
const INTERNAL_LINE = new RegExp(`^\\s*\\[(?:${TAG_CORE}|internal(?: reasoning)?|reasoning|chain[- ]of[- ]thought|thinking)\\]\\s*$`, 'i');
// Internal reasoning must never reach the user: tagged blocks anywhere,
// plus a leading reasoning section (header line until a blank line or
// an explicit answer marker). Bounded, deterministic, no provider call.
const REASONING_BLOCK = /<(think|thinking|reasoning|analysis|internal|chain_of_thought)>[\s\S]*?<\/\1>/gi;
const REASONING_OPEN = /<(?:think|thinking|reasoning|analysis|internal|chain_of_thought)>[\s\S]*$/i;

function collapseWords(line) {
  const tok = line.match(/\S+|\s+/g);
  if (!tok || tok.length < 23) return line;
  const wi = [], lw = [];
  for (let i = 0; i < tok.length; i++) if (!/^\s/.test(tok[i])) { wi.push(i); lw.push(tok[i].toLowerCase()); }
  const n = lw.length, out = [], s = new Set();
  if (n < 12) return line;
  let nt = 0, w = 0;
  while (w <= n - 12) {
    let hit = 0;
    for (let k = 3, mk = Math.min(8, (n - w) >> 2); k <= mk; k++) {
      s.clear(); for (let j = 0; j < k; j++) s.add(lw[w + j]);
      if (s.size < 3) continue;
      let r = 1;
      for (; w + (r + 1) * k <= n; r++) {
        let j = 0; while (j < k && lw[w + j] === lw[w + r * k + j]) j++;
        if (j < k) break;
      }
      if (r >= 4) {
        for (let t = nt, e = wi[w + k - 1]; t <= e; t++) out.push(tok[t]);
        nt = wi[w + r * k - 1] + 1; w += r * k; hit = 1; break;
      }
    }
    if (!hit) w++;
  }
  for (let t = nt; t < tok.length; t++) out.push(tok[t]);
  return out.join('');
}
function collapseSents(line) {
  if (line.length < 15) return line;
  const seg = []; let i = 0, tail = '';
  while (i < line.length) {
    const ws = i; while (i < line.length && (line[i] === ' ' || line[i] === '\t' || line[i] === '\r')) i++;
    const bs = i; while (i < line.length && !'.!?\u061F'.includes(line[i])) i++;
    if (i >= line.length) { tail = line.slice(ws); break; }
    seg.push([line.slice(ws, bs), line.slice(bs, i + 1)]); i++;
  }
  if (seg.length < 3) return line;
  let out = '';
  for (let j = 0; j < seg.length; ) {
    const [ws, b] = seg[j]; let r = 1;
    if (b.length >= 5) while (j + r < seg.length && seg[j + r][1] === b) r++;
    out += ws + b; j += r >= 3 ? r : 1;
  }
  return out + tail;
}
export function collapseDegenerateRepetition(text) {
  const kept = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = collapseSents(collapseWords(rawLine));
    const norm = line.trim().toLowerCase();
    const prev = kept.filter((l) => l.trim()).slice(-2).map((l) => l.trim().toLowerCase());
    if (norm && prev.length === 2 && prev[0] === norm && prev[1] === norm) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

export function stripInternalTelegramTags(text) {
  let out = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0005\u0006]/g, '');
  // Protect fenced code blocks and inline backticks so XML/HTML examples (e.g. <analysis>) survive untouched.
  const protectedSpans = [];
  const rawLines = out.split('\n');
  const maskedLines = [];
  let inFence = false;
  let fenceBuf = [];
  for (const line of rawLines) {
    if (/^\s*```/.test(line)) {
      if (!inFence) {
        inFence = true;
        fenceBuf = [line];
      } else {
        fenceBuf.push(line);
        const idx = protectedSpans.push(fenceBuf.join('\n')) - 1;
        maskedLines.push(`\u0005${idx}\u0006`);
        fenceBuf = [];
        inFence = false;
      }
      continue;
    }
    if (inFence) {
      fenceBuf.push(line);
    } else {
      maskedLines.push(line.replace(/`[^`\n]+`/g, (m) => {
        const idx = protectedSpans.push(m) - 1;
        return `\u0005${idx}\u0006`;
      }));
    }
  }
  if (inFence && fenceBuf.length) {
    const idx = protectedSpans.push(fenceBuf.join('\n')) - 1;
    maskedLines.push(`\u0005${idx}\u0006`);
  }
  out = maskedLines.join('\n');

  out = out.replace(REASONING_BLOCK, '\n').replace(REASONING_OPEN, '');
  out = out.replace(/^\s*\[LLM\s+Mesh\]\s*[:\-]?\s*/i, '');
  out = out.split('\n').filter((line) => !INTERNAL_LINE.test(line)).join('\n');
  out = out.replace(INTERNAL_TAG, (m, a, b, i, s) => (i && s[i - 1] !== '\n' && s[i + m.length] && s[i + m.length] !== '\n' && a && b ? ' ' : ''));
  // Leading reasoning section:
  // - Explicit internal-only markers strip up to blank line, answer delimiter, or EOF.
  // - Reasoning/Thinking strip only when followed by a blank line + next paragraph or explicit Answer delimiter.
  // - Analysis strips ONLY when followed by an explicit Answer/Final answer delimiter so technical openings survive.
  out = out.replace(/^\s*(?:internal reasoning|chain[- ]of[- ]thought)\s*:[^\n]*(?:\n(?!\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)[^\n]*)*?(?=\n\s*\n|\n\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:|$)/i, '');
  out = out.replace(/^\s*(?:reasoning|thinking)\s*:[^\n]*(?:\n(?!\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)[^\n]*)*?(?=\n\s*\n(?=\s*\S)|\n\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)/i, '');
  out = out.replace(/^\s*analysis\s*:[^\n]*(?:\n(?!\s*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)[^\n]*)*?(?=\n(?:[ \t]*\n)*[ \t]*(?:answer|final answer|\u0627\u0644\u0625\u062c\u0627\u0628\u0629)\s*:)/i, '');
  out = out.replace(/^\s*(?:answer|final answer)\s*:\s*/i, '');
  out = out.replace(/\u0005(\d+)\u0006/g, (_, i) => protectedSpans[Number(i)]);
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
  // Telegram has no TeX renderer. Convert simple inline arithmetic after
  // protecting code spans and links. Leave unsupported formulas intact.
  s = s.replace(/\\\(([^()\n]+)\\\)|\$\$([^$\n]+)\$\$|(?<![\\$])\$([^$\n]{1,180})\$(?!\$)/gu, (match, inline, display, single) => {
    if (single && !/[+×÷=]|\\(?:times|cdot|div|pm|leq|geq|neq|text)\b|^\(\d+\s*[-+]\s*\d+\)$/u.test(single)) return match;
    const readable = (inline ?? display ?? single).replace(/\\(times|cdot|div|pm|leq|geq|neq)\b/g,
      (_, operator) => ({ times: '×', cdot: '·', div: '÷', pm: '±', leq: '≤', geq: '≥', neq: '≠' })[operator])
      .replace(/\\text\{([^\\{}\n]+)\}/gu, '$1')
      .replace(/\\%/g, '%');
    return /[\\{}]/.test(readable) ? match : readable.trim();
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
  // non-word boundary before the opener and after the closer, and never
  // cross already-inserted HTML tags (< / >) to avoid crossed spans.
  s = s.replace(/(^|[^*\w])\*([^*\n<>]+)\*(?![\w*])/g, '$1<i>$2</i>');
  s = s.replace(/(^|[^_\w])_([^_\n<>]+)_(?![\w_])/g, '$1<i>$2</i>');
  s = s.replace(/~~([^~\n<>]+)~~/g, '<s>$1</s>');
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

export function formatTelegramChunks(text,{author=null,maxChars=3500,maxChunks=6}={}) {
  let clean=stripTags(stripInternalTelegramTags(text),author)||'(no text output)';
  if(author&&AUTHORS.includes(author)&&!clean.startsWith(`[${author}]`))clean=`[${author}]\n${clean}`;
  return splitTelegramHtml(markdownToTelegramHtml(clean), maxChars, maxChunks);
}
