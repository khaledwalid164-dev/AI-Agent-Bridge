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

export function sanitizeTelegramText(text, { authorDisplay = null, trustedAuthors = null } = {}) {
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
  let clean = sanitizeTelegramText(text, { authorDisplay, trustedAuthors }) || '(no text output)';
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
