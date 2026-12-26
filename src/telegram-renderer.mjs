// Phase 5: Single Telegram rendering boundary and sanitizer.
// Pure module: strips internal status/reasoning/job metadata, enforces
// one truthful author tag, renders Markdown -> Telegram HTML with full
// escaping + clean-text fallback, applies RTL marks on Arabic lines,
// and chunks safely while preserving tags, entities, code blocks, and
// author attribution.

import {
  collapseDegenerateRepetition,
  formatTelegramChunks,
  markdownToTelegramHtml,
  splitTelegramHtml,
  stripInternalTelegramTags,
  telegramHtmlToPlain,
} from './telegram-format.mjs';
import { AUTHOR_DISPLAY_NAMES, stripForeignAuthorTags } from './telegram-agents.mjs';
import { consensusAllowedAuthorTags, consensusLaneParticipants } from './dual-consensus.mjs';

export {
  collapseDegenerateRepetition,
  formatTelegramChunks,
  markdownToTelegramHtml,
  splitTelegramHtml,
  stripInternalTelegramTags,
  telegramHtmlToPlain,
};

const EXTRA_AUTHOR_DISPLAYS = Object.freeze({
  ...AUTHOR_DISPLAY_NAMES,
  consensus: 'Consensus',
  bridge: 'Bridge',
  gemini: 'Gemini',
  'gemini-api': 'Gemini',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  cloudflare: 'Workers-AI',
  'workers-ai': 'Workers-AI',
  cohere: 'Cohere',
  codex: 'Codex',
  claude: 'Claude',
  'claude-code': 'Claude',
  dsh: 'DeepSeek',
  deepseek: 'DeepSeek',
  goose: 'Goose',
  antigravity: 'Antigravity',
  'antigravity-cloud': 'Antigravity',
  'antigravity-local': 'Antigravity',
});

// Raw internal job metadata patterns that must never reach Telegram users.
const RAW_JOB_META_LINE = /^\s*(?:\[(?:job(?:_id|_key)?|correlation_id|idempotency_key|execution_plane|lease_token|dispatch_id|reply_target|handoff_ttl)\s*:[^\]]*\]|(?:job_id|job_key|correlation_id|idempotency_key|execution_plane|lease_token|dispatch_id)\s*[:=]\s*\S+)\s*$/i;
const RAW_JOB_META_INLINE = /\[(?:job(?:_id|_key)?|correlation_id|idempotency_key|execution_plane|lease_token|dispatch_id)\s*:[^\]]*\]\s*/gi;

const INTERNAL_UNTAGGED_PROVIDERS = new Set([
  'auto',
  'llm-mesh',
  'router',
  'unknown',
  'cloud-callback',
  'superpower-mesh',
  'cloud-council',
]);

const REASONING_TAG_CLOSED_RE = /<(think|thought|reasoning|thinking|analysis|internal|chain_of_thought)>[\s\S]*?<\/\1>/gi;
const REASONING_TAG_OPEN_RE = /<(?:think|thought|reasoning|thinking|analysis|internal|chain_of_thought)>[\s\S]*$/i;
const COT_OPENER_RE = /^\s*(?:(?:\*\*|__)?(?:thinking\s+process|thinking|thought|reasoning|internal\s+reasoning|chain[- ]of[- ]thought|scratchpad)(?:\*\*|__)?\s*:|let'?s\s+(?:analyze|think|break\s+down|understand|check|respond)|1[.)]\s*(?:\*\*|__)?(?:analyze|understand|identify|determine)\b|step\s+1\s*:\s*(?:understand|analyze|identify)\b|wait,\s+the\s+user\s+is\s+asking|okay,\s+let'?s\s+(?:respond|answer|see|think)|ok,\s+let'?s\s+(?:respond|answer|see|think)|first,\s+let'?s\b|the\s+user\s+(?:wants|asked|is\s+asking)\b|we\s+need\s+to\s+(?:answer|compute|calculate|find|provide|solve|determine|check)\b|so\s+we\s+output\b)/i;
const STRAY_CJK_ADJACENT_ARABIC_RE = /[\u0600-\u06FF][\u4E00-\u9FFF]|[\u4E00-\u9FFF][\u0600-\u06FF]/;
const STRAY_CJK_AFTER_ARABIC_RE = /([\u0600-\u06FF])[\u4E00-\u9FFF]+/g;
const STRAY_CJK_BEFORE_ARABIC_RE = /[\u4E00-\u9FFF]+([\u0600-\u06FF])/g;
const TRUNCATED_ARITHMETIC_TAIL_RE = /[+\-*/×÷]\s*\d+\s*=\s*\d+\s*,\s*$/;
const COT_STEP_LINE_RE = /^\s*(?:(?:\*\*|__)?(?:thinking\s+process|thinking|thought|reasoning|internal\s+reasoning|chain[- ]of[- ]thought|scratchpad|step\s+\d+|note|draft(?:ing)?(?:\s+response)?)(?:\*\*|__)?\s*:|(?:\d+[.)]|[-*+•])\s+(?:\*\*|__)?(?:analyze|understand|identify|determine|formulate|draft|check|goal|user|language|dialect|tone|constraints?|context|response)\b|let'?s\s+|wait,\s+|okay,\s+|ok,\s+|first,\s+|the\s+user\s+(?:is\s+asking|wants|asked)\b|need\s+to\s+respond\b|respond\s+in\b)/i;
const EXPLICIT_ANSWER_MARKER_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:final\s+answer|answer|response|output|reply|الإجابة|الرد)(?:\*\*|__)?\s*:\s*(.*)$/i;
const ENGLISH_META_REASONING_RE = /\b(?:analyze\s+the\s+(?:user(?:'s)?\s+)?request|respond\s+in\s+(?:egyptian\s+)?arabic|egyptian\s+arabic\s+dialect|draft(?:ing)?\s+(?:the\s+)?response|formulate\s+(?:the\s+)?(?:answer|response)|thinking\s+process|user\s+is\s+asking\s+(?:me|for|about)|step\s+1\s*:\s*understand)\b/i;

function maskCodeSpans(text) {
  const spans = [];
  const rawLines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0005\u0006]/g, '').split('\n');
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
        const idx = spans.push(fenceBuf.join('\n')) - 1;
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
        const idx = spans.push(m) - 1;
        return `\u0005${idx}\u0006`;
      }));
    }
  }
  if (inFence && fenceBuf.length) {
    const idx = spans.push(fenceBuf.join('\n')) - 1;
    maskedLines.push(`\u0005${idx}\u0006`);
  }
  return { masked: maskedLines.join('\n'), spans };
}

function unmaskCodeSpans(text, spans) {
  return String(text ?? '').replace(/\u0005(\d+)\u0006/g, (_, i) => spans[Number(i)] ?? '');
}

const DANGLING_FRAGMENT_END_RE = /\b(?:for|of|to|in|on|with|and|or|the|a|an|is|are|was|were|be|as|at|by|from|that|this|which|because|so|but|equals?)\s*$/i;
const COT_META_WORD_RE = /\b(?:need|should|let'?s|user|step|compute|calculate|answer|output|check|wait|next|then|first|second|now|because|therefore|respond|draft|think|analyze|identify|determine|formulate|goal|dialect|tone|constraints?)\b/i;

function isLikelyConciseAnswerLine(line, { requireNumeric = false } = {}) {
  const s = String(line || '').trim();
  if (!s || s.length > (requireNumeric ? 48 : 160)) return false;
  if (/^(?:\d+[.)]|[-*+•])\s+/.test(s)) return false;
  if (COT_OPENER_RE.test(s) || COT_STEP_LINE_RE.test(s) || ENGLISH_META_REASONING_RE.test(s)) return false;
  if (TRUNCATED_ARITHMETIC_TAIL_RE.test(s) || DANGLING_FRAGMENT_END_RE.test(s)) return false;
  const hasDigit = /[\d\u0660-\u0669]/.test(s);
  if (requireNumeric) {
    if (!hasDigit || COT_META_WORD_RE.test(s)) return false;
    return /^[A-Za-z0-9\u0600-\u06FF\s.,/%+\-=()°^:×÷]+$/.test(s);
  }
  return hasDigit || (!COT_META_WORD_RE.test(s) && s.split(/\s+/).length <= 4 && s.length <= 40);
}

function extractTrailingConciseAnswer(lines, { requireNumeric = false } = {}) {
  const collected = [];
  for (let i = lines.length - 1; i >= 0 && collected.length < 4; i -= 1) {
    const line = lines[i].trim();
    if (!line) {
      if (collected.length > 0) break;
      continue;
    }
    if (!isLikelyConciseAnswerLine(line, { requireNumeric })) break;
    collected.unshift(line);
  }
  if (collected.length === 0 || collected.length >= lines.filter((l) => l.trim()).length) return '';
  const joined = collected.join('\n').trim();
  if (!joined || DANGLING_FRAGMENT_END_RE.test(joined)) return '';
  return joined;
}

function finalizeCotCandidate(candidate, lines, masked) {
  const trimmedCandidate = String(candidate ?? '').trim();
  if (!trimmedCandidate || (trimmedCandidate.length < 12 && DANGLING_FRAGMENT_END_RE.test(trimmedCandidate) && !/[\d\u0660-\u0669]/.test(trimmedCandidate))) {
    const rescued = extractTrailingConciseAnswer(lines, { requireNumeric: true }) || extractTrailingConciseAnswer(lines);
    return rescued || masked;
  }
  return trimmedCandidate;
}

function stripLeadingCotScratchpad(masked, { userLang = null } = {}) {
  const trimmed = masked.trimStart();
  if (!COT_OPENER_RE.test(trimmed)) return masked;

  const lines = trimmed.split('\n');

  // 1. Explicit answer delimiter (e.g. "Answer:", "Final Answer:", "الإجابة:")
  let answerMarkerIdx = -1;
  let answerMarkerRest = '';
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(EXPLICIT_ANSWER_MARKER_RE);
    if (m) {
      const rest = (m[1] ?? '').trim();
      const tail = lines.slice(i + 1).join('\n').trim();
      if (rest || tail) {
        answerMarkerIdx = i;
        answerMarkerRest = rest;
      }
    }
  }
  if (answerMarkerIdx !== -1) {
    const after = [answerMarkerRest, ...lines.slice(answerMarkerIdx + 1)].filter((l, idx) => idx > 0 || l).join('\n').trim();
    if (after) return after;
  }

  // 2. Arabic answer starting after English CoT scratchpad (works for explicit userLang='ar' or clear Arabic prose transition)
  const wantArabicFirst = String(userLang || '').toLowerCase().startsWith('ar') || /[\u0600-\u06FF]/.test(trimmed);
  if (wantArabicFirst) {
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (COT_STEP_LINE_RE.test(line)) continue;
      // Line begins directly with Arabic (ignoring optional markdown heading/bullet/bold punctuation)
      if (/^[#>*\-•\d.)_`"'\s]*[\u0600-\u06FF]/u.test(line) && !ENGLISH_META_REASONING_RE.test(line)) {
        const candidate = lines.slice(i).join('\n').trim();
        if (candidate) return finalizeCotCandidate(candidate, lines, masked);
      }
    }
  }

  // 3. Paragraph-boundary fallback for English answers following CoT scratchpad paragraphs
  const paragraphs = trimmed.split(/\n\s*\n/);
  if (paragraphs.length >= 2) {
    let firstAnswerPara = -1;
    for (let i = 0; i < paragraphs.length; i += 1) {
      const pLines = paragraphs[i].split('\n').map((l) => l.trim()).filter(Boolean);
      if (pLines.length === 0) continue;
      const isCotPara = COT_OPENER_RE.test(pLines[0]) || pLines.every((l) => COT_STEP_LINE_RE.test(l) || /^\s*(?:\d+[.)]|[-*+•])\s+/.test(l));
      if (!isCotPara) {
        firstAnswerPara = i;
        break;
      }
    }
    if (firstAnswerPara > 0) {
      const candidate = paragraphs.slice(firstAnswerPara).join('\n\n').trim();
      if (candidate) return finalizeCotCandidate(candidate, lines, masked);
    }
  }

  // 4. Concise numeric trailing answer lines after single-paragraph CoT scratchpad (no blank line)
  const trailingNumeric = extractTrailingConciseAnswer(lines, { requireNumeric: true });
  if (trailingNumeric) return trailingNumeric;

  return masked;
}

export function stripReasoningLeak(text, { userLang = null, stripStrayCjk = true } = {}) {
  const { masked, spans } = maskCodeSpans(text);
  let out = masked
    .replace(REASONING_TAG_CLOSED_RE, '')
    .replace(REASONING_TAG_OPEN_RE, '');
  out = stripLeadingCotScratchpad(out, { userLang });
  if (stripStrayCjk && (String(userLang || '').toLowerCase().startsWith('ar') || /[\u0600-\u06FF]/.test(out))) {
    out = out
      .replace(STRAY_CJK_AFTER_ARABIC_RE, '$1')
      .replace(STRAY_CJK_BEFORE_ARABIC_RE, '$1');
  }
  return unmaskCodeSpans(out, spans).replace(/\n{3,}/g, '\n\n').trim();
}

export function isCorruptedReasoningOutput(text, userLang = 'en') {
  const cleaned = stripReasoningLeak(text, { userLang, stripStrayCjk: false }).trim();
  if (!cleaned) return true;
  const { masked } = maskCodeSpans(cleaned);
  const proseOnly = masked.replace(/\u0005\d+\u0006/g, ' ').trim();
  if (COT_OPENER_RE.test(proseOnly) || /<(?:think|thought|reasoning|thinking|analysis|internal|chain_of_thought)\b/i.test(proseOnly)) {
    return true;
  }
  if (TRUNCATED_ARITHMETIC_TAIL_RE.test(proseOnly)) {
    return true;
  }
  if (String(userLang || 'en').toLowerCase().startsWith('ar')) {
    if (STRAY_CJK_ADJACENT_ARABIC_RE.test(proseOnly)) {
      return true;
    }
    const hasArabic = /[\u0600-\u06FF]/.test(proseOnly);
    const englishWords = proseOnly.replace(/https?:\/\/\S+/gi, ' ').match(/\b[A-Za-z]{2,}\b/g) || [];
    if (ENGLISH_META_REASONING_RE.test(proseOnly) && (!hasArabic || englishWords.length > 6)) {
      return true;
    }
    if (!hasArabic && englishWords.length >= 5) {
      return true;
    }
  }
  return false;
}

export function resolveTruthfulAuthorDisplay({ author = null, targetAgent = null, provider = null } = {}) {
  const norm = (v) => String(v ?? '').trim().toLowerCase();
  if (consensusLaneParticipants(author) || consensusLaneParticipants(targetAgent) || (!author && !targetAgent && consensusLaneParticipants(provider))) {
    return 'Consensus';
  }
  const a = norm(author);
  if (a && EXTRA_AUTHOR_DISPLAYS[a]) return EXTRA_AUTHOR_DISPLAYS[a];
  if (a && author && /^[A-Za-z0-9 ._-]{1,32}$/.test(String(author).trim()) && !INTERNAL_UNTAGGED_PROVIDERS.has(a)) {
    return String(author).trim();
  }

  const t = norm(targetAgent);
  if (t && AUTHOR_DISPLAY_NAMES[t]) return AUTHOR_DISPLAY_NAMES[t];
  if (t === 'bridge') return 'Bridge';

  if (['auto', 'llm-mesh', 'multimodal', 'chat', 'research', 'ask', 'router'].includes(t) || ['auto', 'llm-mesh'].includes(a)) {
    const p = norm(provider);
    if (p && EXTRA_AUTHOR_DISPLAYS[p]) return EXTRA_AUTHOR_DISPLAYS[p];
    if (p && !INTERNAL_UNTAGGED_PROVIDERS.has(p)) {
      return String(provider).trim();
    }
  }
  return null;
}

export function sanitizeTelegramText(text, { authorDisplay = null, trustedAuthors = null, userLang = null } = {}) {
  let out = stripInternalTelegramTags(text);
  out = out
    .split('\n')
    .filter((line) => !RAW_JOB_META_LINE.test(line))
    .join('\n')
    .replace(RAW_JOB_META_INLINE, '');
  // Strip any leading [Bridge] tag if another truthful author is set,
  // and strip any foreign/spoofed known-agent tags.
  if (authorDisplay && authorDisplay !== 'Bridge') {
    out = out.replace(/^\s*\[Bridge\]\s*[:\-]?\s*/i, '');
  }
  const allowedTags = Array.isArray(trustedAuthors) && trustedAuthors.length ? trustedAuthors : authorDisplay;
  out = stripForeignAuthorTags(out, allowedTags);
  if (authorDisplay === 'Bridge') {
    out = out.replace(/^(?:\s*\[Bridge\]\s*)+/i, '[Bridge] ');
  }
  if (authorDisplay && (out.startsWith(`[${authorDisplay}] `) || out.startsWith(`[${authorDisplay}]\n`))) {
    const tag = `[${authorDisplay}]`;
    const body = stripReasoningLeak(out.slice(tag.length), { userLang });
    out = body ? `${tag}\n${body}` : tag;
  } else {
    out = stripReasoningLeak(out, { userLang });
  }
  return collapseDegenerateRepetition(out).replace(/\n{3,}/g, '\n\n').trim();
}

function stripHtmlTagsForRtlCheck(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const openIdx = line.indexOf('<', i);
    if (openIdx === -1) {
      out += line.slice(i);
      break;
    }
    out += line.slice(i, openIdx);
    const closeIdx = line.indexOf('>', openIdx + 1);
    if (closeIdx === -1) {
      out += line.slice(openIdx);
      break;
    }
    if (closeIdx > openIdx + 1) {
      i = closeIdx + 1;
    } else {
      out += '<>';
      i = closeIdx + 1;
    }
  }
  return out;
}

export function applyRtlDirectionMarks(html) {
  let inPre = false;
  return String(html ?? '')
    .split('\n')
    .map((line) => {
      if (line.includes('<pre>')) inPre = true;
      const wasInPre = inPre;
      if (line.includes('</pre>')) inPre = false;
      if (wasInPre) return line;
      const plain = stripHtmlTagsForRtlCheck(line).trim();
      if (!plain) return line;
      // Add \u200F if line starts with Arabic (ignoring bullets/digits/tags)
      // and does not already carry \u200F.
      if (!line.startsWith('\u200F') && /^[\s•\d.)\-:*]*[\u0600-\u06FF]/.test(plain)) {
        return `\u200F${line}`;
      }
      return line;
    })
    .join('\n');
}

export function renderTelegramReply(text, {
  author = null,
  targetAgent = null,
  provider = null,
  userLang = null,
  maxChars = 3500,
  maxChunks = 6,
  repeatAuthorOnChunks = true,
} = {}) {
  const hasExplicitConsensus = Boolean(
    consensusLaneParticipants(author) || consensusLaneParticipants(targetAgent) || (!author && !targetAgent && consensusLaneParticipants(provider)),
  );
  const laneSource = hasExplicitConsensus
    ? (consensusLaneParticipants(provider) ? provider : (consensusLaneParticipants(targetAgent) ? targetAgent : author))
    : null;
  const trustedAuthors = hasExplicitConsensus ? consensusAllowedAuthorTags(laneSource) : null;
  const authorDisplay = resolveTruthfulAuthorDisplay({ author, targetAgent, provider });
  let clean = sanitizeTelegramText(text, { authorDisplay, trustedAuthors, userLang }) || '(no text output)';
  const hasLeadingAllowed = trustedAuthors
    ? trustedAuthors.some(t => clean === `[${t}]` || clean.startsWith(`[${t}] `) || clean.startsWith(`[${t}]\n`))
    : Boolean(authorDisplay && (clean === `[${authorDisplay}]` || clean.startsWith(`[${authorDisplay}] `) || clean.startsWith(`[${authorDisplay}]\n`)));
  if (authorDisplay && !hasLeadingAllowed) {
    clean = `[${authorDisplay}]\n${clean}`;
  }

  const html = applyRtlDirectionMarks(markdownToTelegramHtml(clean));
  const rawChunks = splitTelegramHtml(html, maxChars, maxChunks);
  const tagHtml = authorDisplay ? `<b>[${authorDisplay}]</b>` : null;
  const tagPlain = authorDisplay ? `[${authorDisplay}]` : null;

  const htmlChunks = rawChunks.map((chunk, index) => {
    if (!repeatAuthorOnChunks || index === 0 || !tagPlain) return chunk;
    if (chunk.startsWith(tagPlain) || chunk.startsWith(tagHtml)) return chunk;
    const prefix = `${tagPlain}\n`;
    if (prefix.length + chunk.length <= maxChars) return `${prefix}${chunk}`;
    return chunk;
  });

  const plainChunks = htmlChunks.map((chunk) => telegramHtmlToPlain(chunk));
  const out = {
    author: authorDisplay,
    html,
    htmlChunks,
    plainChunks,
  };
  Object.defineProperties(out, {
    truncated: { value: Boolean(rawChunks.truncated), enumerable: false },
    resumeOffset: { value: rawChunks.resumeOffset ?? null, enumerable: false },
    omittedChars: { value: rawChunks.omittedChars ?? 0, enumerable: false },
  });
  return out;
}

export function formatTelegramErrorReply({
  blocker,
  nextStep = null,
  author = 'bridge',
  arabic = false,
} = {}) {
  const authorDisplay = resolveTruthfulAuthorDisplay({ author }) || 'Bridge';
  const cleanBlocker = sanitizeTelegramText(String(blocker || (arabic ? 'حدث خطأ غير متوقع' : 'Unexpected error')), { authorDisplay })
    .replace(/\bat\s+\S+:\d+:\d+/g, '') // strip any stack location
    .trim();
  let cleanNextStep = nextStep
    ? sanitizeTelegramText(String(nextStep), { authorDisplay })
      .replace(/\bat\s+\S+:\d+:\d+/g, '')
      .trim()
    : '';
  if (authorDisplay && cleanNextStep.startsWith(`[${authorDisplay}]`)) {
    cleanNextStep = cleanNextStep.slice(`[${authorDisplay}]`.length).replace(/^[:\-\s]+/, '').trim();
  }
  const body = cleanNextStep
    ? (arabic ? `${cleanBlocker}\nالخطوة التالية: ${cleanNextStep}` : `${cleanBlocker}\nNext step: ${cleanNextStep}`)
    : cleanBlocker;
  return `[${authorDisplay}]\n${body}`;
}
