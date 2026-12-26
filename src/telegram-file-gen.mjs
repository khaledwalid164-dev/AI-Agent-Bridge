// Cloud file/document generation ($0 providers only) for Telegram /file, /doc, and owner NL requests.
// Zero Node-only APIs so this module runs identically in Cloudflare Workers and Node tests.

import { executeAntigravityCloud } from './antigravity-adapter.mjs';
import { executeLlmMeshCascade, isMeshProviderCostAllowed, MESH_PROVIDER_CONFIGS } from './llm-mesh.mjs';
import { parseFileCreationRequest, sanitizeArtifactFilename } from './telegram-artifacts.mjs';
import { buildOrganizedHtmlDocument, buildSimplePdfBytes } from './telegram-report-builder.mjs';
import { runWorkersAiGuarded } from './workers-ai-budget.mjs';

export const MAX_CLOUD_FILE_BYTES = 128 * 1024;

const EXT_TO_MIME = Object.freeze({
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  pdf: 'application/pdf',
});

const REFUSED_CREDENTIAL_RE = /^(?:\.env(?:[._-].*)?|\.npmrc|\.netrc|\.git-credentials|(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:[._-].*)?|credentials.*|secrets.*)$|\.(?:env|pem|key|p12|pfx|kdbx|keystore|jks)$/i;
const CREDENTIAL_SPEC_TOKEN_RE = /(?:^|[\s:"'«`(\[,/\\])(\.env(?:\.[^\s"'»`),\].,;:!?؟،؛]*)?|\.npmrc|\.netrc|\.git-credentials|(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.[^\s"'»`),\].,;:!?؟،؛]*)?|[^\s/\\"'«`(\[,]+\.(?:env|pem|key|p12|pfx|kdbx|keystore|jks)|(?:credentials|secrets?)\.[A-Za-z0-9_.-]+)(?=$|[\s"'»`),\].,;:!?؟،؛])/iu;
const LOCAL_REPO_HINT_RE = /\b(?:repo|git|workspace|project|local|compile|build)\b|المشروع|المجلد/i;
const REFUSAL_ONLY_RE = /^(?:i(?:'m| am)?\s+sorry[,.]?\s+|sorry[,.]?\s+)?(?:i\s+(?:cannot|can't|am unable to|must decline|won't)|as an ai\b|عذرا[ً،]?\s*(?:لا\s+(?:أستطيع|استطيع|يمكنني))|لا\s+(?:أستطيع|استطيع|يمكنني)|آسف)/i;

export function isRefusedCredentialFilename(filename) {
  const leaf = String(filename ?? '').trim().split(/[/\\]+/).pop() || '';
  if (!leaf) return false;
  return REFUSED_CREDENTIAL_RE.test(leaf.toLowerCase());
}

export function stripOuterCodeFence(raw) {
  const s = String(raw ?? '').trim();
  const open = /^```[^\r\n]*\r?\n/.exec(s);
  if (!open) return s;
  const rest = s.slice(open[0].length);
  if (/```[\t ]*$/.test(rest)) {
    return rest.replace(/(?:\r?\n)?```[\t ]*$/, '');
  }
  return s;
}

export function mimeTypeForFilename(filename) {
  const leaf = String(filename ?? '').trim().toLowerCase();
  const dot = leaf.lastIndexOf('.');
  const ext = dot >= 0 ? leaf.slice(dot + 1) : '';
  return EXT_TO_MIME[ext] || 'text/plain; charset=utf-8';
}

function hasAnyMeshKey(env = {}) {
  return Object.values(MESH_PROVIDER_CONFIGS).some((cfg) => {
    if (!cfg || !isMeshProviderCostAllowed(cfg.id, env)) return false;
    if (typeof env[cfg.envKey] === 'string' && env[cfg.envKey].trim()) return true;
    return Boolean(cfg.allowKeyless && cfg.keylessFlag && String(env[cfg.keylessFlag] || '') === '1');
  });
}

function truncateUtf8Bytes(text, maxBytes = MAX_CLOUD_FILE_BYTES) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  if (bytes.byteLength <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

function isUsableGeneratedContent(raw) {
  const content = stripOuterCodeFence(raw);
  const trimmed = content.trim();
  if (!trimmed) return null;
  if (trimmed.length < 400 && REFUSAL_ONLY_RE.test(trimmed)) return null;
  return content;
}

function extractWorkersAiText(result) {
  if (typeof result === 'string') return result;
  if (typeof result?.response === 'string') return result.response;
  if (typeof result?.result?.response === 'string') return result.result.response;
  const choice = result?.choices?.[0]?.message?.content;
  return typeof choice === 'string' ? choice : '';
}

async function generateCloudFileContent({ filename, spec, env = {}, fetchImpl = fetch, state = null }) {
  const isPdfOrHtmlDoc = /\.(?:pdf|html?)$/i.test(filename);
  const systemPrompt = isPdfOrHtmlDoc
    ? `You generate well-structured Markdown content (headings, bullet points, tables, concise code blocks) for a document named "${filename}". Output ONLY the Markdown content with no conversational preamble or apology.`
    : `You generate the exact raw file content for "${filename}". Output ONLY the raw content for ${filename} with no conversational preamble, no apology, no explanation, and no outer markdown code fences.`;
  const userPrompt = `Create the complete content for "${filename}" matching this request:\n${spec}`;

  if (typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) {
    try {
      const res = await executeAntigravityCloud({
        prompt: userPrompt,
        systemInstruction: systemPrompt,
        mode: 'code',
        env,
        fetchImpl,
      });
      const content = isUsableGeneratedContent(res?.output);
      if (content) return { ok: true, content, provider: res.provider || 'antigravity-cloud', model: res.model || null };
    } catch { /* fall through to next $0 backend */ }
  }

  if (hasAnyMeshKey(env)) {
    try {
      const res = await executeLlmMeshCascade({
        task: userPrompt,
        mode: 'code',
        env,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        fetchImpl,
      });
      const content = isUsableGeneratedContent(res?.output);
      if (content) return { ok: true, content, provider: res.provider || 'llm-mesh', model: res.model || null };
    } catch { /* fall through to Workers AI */ }
  }

  if (env.AI?.run) {
    try {
      const guarded = await runWorkersAiGuarded({
        env,
        model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        input: {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 4096,
          temperature: 0.2,
        },
        state,
      });
      if (guarded.ok) {
        const content = isUsableGeneratedContent(extractWorkersAiText(guarded.result));
        if (content) return { ok: true, content, provider: 'workers-ai', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' };
      }
    } catch { /* all $0 backends failed */ }
  }

  return { ok: false };
}

export async function handleTelegramCloudFileGen({
  text,
  env = {},
  chatId,
  threadId = null,
  arabic = false,
  isOwner = false,
  daemonsConnected = 0,
  expectedBotUsername,
  deps = {},
  fetchImpl = fetch,
} = {}) {
  const req = parseFileCreationRequest(text, expectedBotUsername);
  if (!req) return { handled: false };
  if (!req.isCommand && !isOwner) return { handled: false };

  const { sendReply, sendMultipart } = deps;
  if (!req.spec) {
    const usage = arabic
      ? `اكتب اسم الملف أو وصفه بعد /${req.command} (مثال: /${req.command} report.md ملخص قصير).`
      : `Add a filename or description after /${req.command} (e.g. /${req.command} report.md short summary).`;
    return {
      handled: true,
      delivered: await sendReply?.(env, chatId, usage, threadId),
    };
  }

  const filename = sanitizeArtifactFilename(req.requestedFilename, 'output.txt');
  const specTrimmed = req.spec.replace(/^["'«`\s]+|["'»`\s]+$/g, '');
  const specCredMatch = CREDENTIAL_SPEC_TOKEN_RE.exec(req.spec);
  if (
    isRefusedCredentialFilename(filename)
    || isRefusedCredentialFilename(specTrimmed)
    || (specCredMatch && isRefusedCredentialFilename(specCredMatch[1]))
  ) {
    const refusal = arabic
      ? 'مرفوض: لا يمكن إنشاء أو توليد ملفات المفاتيح أو الأسرار أو ملفات .env.'
      : 'Refused: credential, secret, .env, and private-key files cannot be generated.';
    return {
      handled: true,
      refused: true,
      reason: 'credential_filename',
      delivered: await sendReply?.(env, chatId, refusal, threadId),
    };
  }

  if (isOwner && env.LOCAL_AGENT_EXEC_ENABLED === '1' && daemonsConnected > 0 && LOCAL_REPO_HINT_RE.test(req.spec)) {
    return { handled: false, routeToLocal: true };
  }

  const isPdfCommand = req.command === 'pdf' || filename.toLowerCase().endsWith('.pdf');
  const isHtmlCommand = req.command === 'html' || /\.html?$/i.test(filename);
  const genTargetName = isPdfCommand ? `${filename.replace(/\.pdf$/i, '') || 'document'}.md` : filename;
  const generated = await generateCloudFileContent({ filename: genTargetName, spec: req.spec, env, fetchImpl });
  if (!generated.ok) {
    const unavailableMsg = arabic
      ? 'تعذر إنشاء الملف حالياً لأن مزوّدات التوليد المجانية ($0) غير متاحة. لم يتم إنشاء أي ملف.'
      : 'Could not generate the file right now because no $0 cloud generation provider succeeded. No file was created.';
    return {
      handled: true,
      unavailable: true,
      delivered: await sendReply?.(env, chatId, unavailableMsg, threadId),
    };
  }

  let outFilename = filename;
  let mimeType = mimeTypeForFilename(outFilename);
  let bytes;
  let caption = arabic ? `تم إنشاء الملف: ${outFilename}` : `Generated file: ${outFilename}`;
  let preferHtmlForRtl = false;
  const docTitle = req.spec.slice(0, 100) || outFilename;

  if (isPdfCommand) {
    let sourceText = generated.content;
    let pdfRes = buildSimplePdfBytes({ title: docTitle, text: sourceText });
    if (pdfRes.preferHtmlForRtl) {
      preferHtmlForRtl = true;
      outFilename = sanitizeArtifactFilename(`${filename.replace(/\.pdf$/i, '') || 'document'}.html`, 'document.html');
      mimeType = 'text/html; charset=utf-8';
      let md = sourceText;
      let html = buildOrganizedHtmlDocument({ title: docTitle, markdownBody: md, arabic: true });
      bytes = new TextEncoder().encode(html);
      while (bytes.byteLength > MAX_CLOUD_FILE_BYTES && md.length > 256) {
        md = md.slice(0, Math.floor(md.length * 0.7));
        html = buildOrganizedHtmlDocument({ title: docTitle, markdownBody: md, arabic: true });
        bytes = new TextEncoder().encode(html);
      }
      if (bytes.byteLength > MAX_CLOUD_FILE_BYTES) {
        bytes = truncateUtf8Bytes(html, MAX_CLOUD_FILE_BYTES);
      }
      caption = arabic
        ? `تم إنشاء ملف HTML منسّق (${outFilename}) لأن HTML يدعم الخط العربي واتجاه RTL بشكل أوضح، ويحتوي على زر طباعة / حفظ PDF بضغطة واحدة.`
        : `Generated print-ready RTL HTML (${outFilename}) for crisp Arabic typography, with a 1-click Print / Save as PDF button.`;
    } else {
      while (pdfRes.bytes.byteLength > MAX_CLOUD_FILE_BYTES && sourceText.length > 256) {
        sourceText = sourceText.slice(0, Math.floor(sourceText.length * 0.7));
        pdfRes = buildSimplePdfBytes({ title: docTitle, text: sourceText });
      }
      bytes = pdfRes.bytes;
    }
  } else if (isHtmlCommand) {
    if (/\.svg$/i.test(outFilename)) {
      outFilename = sanitizeArtifactFilename(`${outFilename}.html`, 'document.html');
    }
    mimeType = 'text/html; charset=utf-8';
    const rawContent = generated.content;
    const isRawHtml = /^(?:<!doctype\s+html|<html\b)/i.test(rawContent.trim());
    let rawSlice = rawContent;
    let fence = '';
    if (isRawHtml) {
      const backtickRuns = rawContent.match(/`+/g) || [];
      const maxRun = backtickRuns.reduce((m, s) => Math.max(m, s.length), 2);
      fence = '`'.repeat(maxRun + 1);
    }
    let md = isRawHtml ? `${fence}html\n${rawSlice}\n${fence}` : rawContent;
    let html = buildOrganizedHtmlDocument({ title: docTitle, markdownBody: md, arabic });
    bytes = new TextEncoder().encode(html);
    while (bytes.byteLength > MAX_CLOUD_FILE_BYTES && (isRawHtml ? rawSlice.length > 128 : md.length > 256)) {
      if (isRawHtml) {
        rawSlice = rawSlice.slice(0, Math.floor(rawSlice.length * 0.7));
        md = `${fence}html\n${rawSlice}\n${fence}`;
      } else {
        md = md.slice(0, Math.floor(md.length * 0.7));
      }
      html = buildOrganizedHtmlDocument({ title: docTitle, markdownBody: md, arabic });
      bytes = new TextEncoder().encode(html);
    }
    if (bytes.byteLength > MAX_CLOUD_FILE_BYTES) {
      bytes = truncateUtf8Bytes(html, MAX_CLOUD_FILE_BYTES);
    }
    caption = arabic ? `تم إنشاء الملف: ${outFilename}` : `Generated file: ${outFilename}`;
  } else {
    if (/\.svg$/i.test(outFilename) || /^image\/svg\+xml\b/i.test(mimeType)) {
      outFilename = sanitizeArtifactFilename(
        /\.svg$/i.test(outFilename) ? `${outFilename}.txt` : `${outFilename}.svg.txt`,
        'drawing.svg.txt',
      );
      mimeType = 'text/plain; charset=utf-8';
      caption = arabic ? `تم إنشاء الملف: ${outFilename}` : `Generated file: ${outFilename}`;
    }
    bytes = truncateUtf8Bytes(generated.content, MAX_CLOUD_FILE_BYTES);
  }

  const delivered = await sendMultipart?.(
    env,
    'sendDocument',
    {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: Number(threadId) } : {}),
      caption,
    },
    'document',
    bytes,
    outFilename,
    mimeType,
  );

  return {
    handled: true,
    kind: 'file',
    filename: outFilename,
    mimeType,
    ...(preferHtmlForRtl ? { preferHtmlForRtl: true } : {}),
    provider: generated.provider,
    model: generated.model,
    bytesLength: bytes.byteLength,
    delivered,
    generated_media: { kind: 'document', provider: generated.provider, content_type: mimeType, filename: outFilename },
  };
}
