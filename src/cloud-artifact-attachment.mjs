// Authorized cloud artifact validation, full UTF-8 redaction, and oversized splitting/rejection.
// Extracted from src/mcp.mjs to keep mcp.mjs under its line-count ratchet.
import { redactSensitiveText } from './security.mjs';
import { shouldAutoDeliverDocument } from './telegram-report-builder.mjs';
import {
  MAX_ARTIFACTS,
  MAX_ARTIFACT_JSON_BYTES,
  decodeArtifactBase64,
  deduplicateArtifactFilenames,
  maybeBuildResearchReportArtifact,
  sanitizeArtifactFilename,
  utf8ToBase64,
} from './telegram-artifacts.mjs';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|sql|xml|javascript|typescript|x-python|x-yaml|yaml|x-env|x-ini|x-toml|x-config|x-sh|x-bat|x-ps1|x-pem|x-key|x-shellscript)|image\/svg\+xml)/i;
const TEXT_EXT_RE = /\.(?:env|log|ini|toml|cfg|conf|properties|sh|bat|ps1|pem|key|md|txt|py|js|mjs|ts|json|csv|html|css|svg|yaml|yml|sql)$/i;

function isHighRiskCredentialFile(filename = '') {
  const leaf = String(filename || '').split(/[/\\]+/).pop()?.toLowerCase().trim() || '';
  if (!leaf) return false;
  return leaf === '.env' || leaf.startsWith('.env.') || leaf.endsWith('.env') || leaf.endsWith('.pem') || leaf.endsWith('.key') || leaf.endsWith('.p12') || leaf.endsWith('.pfx');
}

function isPrintableUtf8(buffer) {
  if (!buffer || !(buffer instanceof Uint8Array)) return false;
  if (buffer.length === 0) return true;
  const sampleLen = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    const b = buffer[i];
    if (b === 0) return false;
    if (b < 32 && b !== 9 && b !== 10 && b !== 13) return false;
  }
  let end = sampleLen;
  if (sampleLen < buffer.length) {
    while (end > 0 && (buffer[end - 1] & 0xC0) === 0x80) end -= 1;
    if (end > 0 && buffer[end - 1] >= 0xC0) end -= 1;
  }
  try {
    UTF8_FATAL_DECODER.decode(buffer.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

function isTextArtifactMime(mimeType = '', filename = '', decodedBuffer = null) {
  if (isHighRiskCredentialFile(filename)) return true;
  const mime = String(mimeType || '').toLowerCase();
  if (mime === 'application/octet-stream') {
    return isPrintableUtf8(decodedBuffer) || TEXT_EXT_RE.test(String(filename || ''));
  }
  if (TEXT_MIME_RE.test(mime)) return true;
  return TEXT_EXT_RE.test(String(filename || ''));
}

const REDACT_CHUNK_CHARS = 65_536;
const REDACT_OVERLAP_CHARS = 2048;

function isCleanRedactionBoundary(s, start, cut, secrets) {
  const left = s.slice(Math.max(start, cut - REDACT_OVERLAP_CHARS), cut);
  const right = s.slice(cut, Math.min(s.length, cut + REDACT_OVERLAP_CHARS));
  const combined = redactSensitiveText(left + right, secrets, Number.MAX_SAFE_INTEGER);
  const split = redactSensitiveText(left, secrets, Number.MAX_SAFE_INTEGER)
    + redactSensitiveText(right, secrets, Number.MAX_SAFE_INTEGER);
  return combined === split;
}

function redactLargeText(text, secrets = []) {
  const s = String(text ?? '');
  if (s.length <= REDACT_CHUNK_CHARS) return redactSensitiveText(s, secrets, Number.MAX_SAFE_INTEGER);
  const out = [];
  let start = 0;
  while (start < s.length) {
    let end = Math.min(s.length, start + REDACT_CHUNK_CHARS);
    if (end < s.length) {
      const nl = s.lastIndexOf('\n', end);
      if (nl > start + Math.floor(REDACT_CHUNK_CHARS * 0.5)) end = nl + 1;
      else if (/[\uD800-\uDBFF]/.test(s[end - 1])) end -= 1;

      const maxProbeEnd = Math.min(s.length, end + 8192);
      while (end < maxProbeEnd && !isCleanRedactionBoundary(s, start, end, secrets)) {
        end = Math.min(maxProbeEnd, end + 256);
        if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1])) end -= 1;
      }
      if (end < s.length && !isCleanRedactionBoundary(s, start, end, secrets)) {
        // Dense secret run near boundary: redact extended overlap slice and stitch cleanly via unredacted anchor if possible,
        // or expand to end of current run so no straddling secret can leak.
        end = Math.min(s.length, end + REDACT_OVERLAP_CHARS);
      }
    }
    out.push(redactSensitiveText(s.slice(start, end), secrets, Number.MAX_SAFE_INTEGER));
    start = end;
  }
  return out.join('');
}

export function utf8ByteLength(text) {
  return TEXT_ENCODER.encode(String(text ?? '')).byteLength;
}

/**
 * Split a UTF-8 string into chunks strictly <= maxBytes each without splitting
 * multi-byte UTF-8 sequences (Arabic, CJK, emoji) or UTF-16 surrogate pairs.
 */
export function splitUtf8ByBytes(text, maxBytes = MAX_ARTIFACT_JSON_BYTES) {
  const input = String(text ?? '');
  if (!input) return [];
  const cap = Math.max(4, Math.floor(maxBytes));
  if (utf8ByteLength(input) <= cap) return [input];

  const parts = [];
  let start = 0;
  while (start < input.length) {
    let bytes = 0;
    let end = start;
    let lastNewline = -1;
    while (end < input.length) {
      const cp = input.codePointAt(end);
      const step = cp > 0xffff ? 2 : 1;
      const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (bytes + charBytes > cap) break;
      bytes += charBytes;
      if (cp === 0x0a) lastNewline = end + 1;
      end += step;
    }
    if (end === start) {
      const cp = input.codePointAt(start);
      end = start + (cp > 0xffff ? 2 : 1);
    } else if (end < input.length && lastNewline > start && lastNewline >= start + Math.floor((end - start) * 0.5)) {
      end = lastNewline;
    }
    parts.push(input.slice(start, end));
    start = end;
  }
  return parts;
}

function buildManifestEntries(artifacts = []) {
  return artifacts.map((art, idx) => {
    const byteCount = typeof art.bytes === 'number'
      ? art.bytes
      : (art.bytes?.byteLength ?? decodeArtifactBase64(art.base64, MAX_ARTIFACT_JSON_BYTES)?.byteLength ?? 0);
    return {
      part: idx + 1,
      filename: art.filename,
      mimeType: art.mimeType || 'application/octet-stream',
      bytes: byteCount,
      required: art.required !== false,
    };
  });
}

function countNonWhitespaceChars(str) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 32) count += 1;
  }
  return count;
}

function redactExplicitArtifact(raw, secrets, maxBytes, index) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'invalid_artifact_entry', index };
  const filename = sanitizeArtifactFilename(raw.filename, `artifact-${index + 1}.txt`);
  if (isHighRiskCredentialFile(raw.filename) || isHighRiskCredentialFile(filename)) {
    return { ok: false, reason: 'blocked_credential_artifact', filename, index };
  }
  const mimeType = String(raw.mimeType || raw.mime_type || raw.content_type || 'application/octet-stream').split(';')[0].trim().slice(0, 100);
  const rawBase64 = typeof raw.base64 === 'string' && raw.base64.trim()
    ? raw.base64
    : (typeof raw.bytes_base64 === 'string' && raw.bytes_base64.trim() ? raw.bytes_base64 : null);
  if (!rawBase64) {
    return { ok: false, reason: 'missing_base64', filename, index };
  }
  const caption = typeof raw.caption === 'string' && raw.caption.trim() ? raw.caption.trim().slice(0, 200) : '';
  const decoded = decodeArtifactBase64(rawBase64, maxBytes);
  if (!decoded) {
    const cleanedLen = /\s/.test(rawBase64) ? countNonWhitespaceChars(rawBase64) : rawBase64.length;
    const estBytes = Math.floor((cleanedLen * 3) / 4);
    if (estBytes > maxBytes) {
      return { ok: false, reason: 'artifact_too_large', filename, bytes: estBytes, max_bytes: maxBytes, index };
    }
    return { ok: false, reason: 'invalid_base64', filename, index };
  }

  if (isTextArtifactMime(mimeType, filename, decoded)) {
    const rawText = TEXT_DECODER.decode(decoded);
    const redacted = redactLargeText(rawText, secrets);
    const redactedBytes = utf8ByteLength(redacted);
    if (redactedBytes > maxBytes) {
      return { ok: false, reason: 'artifact_too_large', filename, bytes: redactedBytes, max_bytes: maxBytes, index };
    }
    return {
      ok: true,
      artifact: {
        filename,
        mimeType,
        base64: utf8ToBase64(redacted),
        bytes: redactedBytes,
        required: raw.required !== false,
        ...(caption ? { caption } : {}),
      },
    };
  }

  return {
    ok: true,
    artifact: {
      filename,
      mimeType,
      base64: /\s/.test(rawBase64) ? rawBase64.replace(/\s+/g, '') : rawBase64,
      bytes: decoded.byteLength,
      required: raw.required !== false,
      ...(caption ? { caption } : {}),
    },
  };
}

/**
 * Prepare full, redacted, UTF-8-byte-safe attachments from a cloud execution result
 * BEFORE display summary truncation (e.g. completionReplySummary's 16k cap).
 * Never silently truncates or drops oversized artifacts.
 */
export function prepareCloudArtifacts({
  execResult = null,
  deliveryPayload = null,
  task = '',
  secrets = [],
  maxBytes = MAX_ARTIFACT_JSON_BYTES,
  maxArtifacts = MAX_ARTIFACTS,
  depthMode = 'balanced',
  sources = [],
  images = [],
  arabic = false,
  requireReportRequest = false,
} = {}) {
  const explicit = Array.isArray(execResult?.artifacts) && execResult.artifacts.length > 0
    ? execResult.artifacts
    : (Array.isArray(deliveryPayload?.artifacts) && deliveryPayload.artifacts.length > 0 ? deliveryPayload.artifacts : null);

  if (explicit) {
    const accepted = [];
    const rejected = [];
    for (let i = 0; i < explicit.length; i += 1) {
      if (accepted.length >= maxArtifacts) {
        rejected.push({ reason: 'too_many_artifacts', index: i, filename: sanitizeArtifactFilename(explicit[i]?.filename, `artifact-${i + 1}.txt`), max_artifacts: maxArtifacts });
        continue;
      }
      const res = redactExplicitArtifact(explicit[i], secrets, maxBytes, i);
      if (res.ok) accepted.push(res.artifact);
      else rejected.push(res);
    }
    const rejection = rejected.length > 0
      ? { status: 'rejected_partial', errors: rejected, max_bytes: maxBytes }
      : null;
    const dedupedAccepted = deduplicateArtifactFilenames(accepted);
    const allRejectedStatus = rejected.some(r => r.reason === 'artifact_too_large')
      ? 'rejected_oversized'
      : 'rejected_blocked';
    return {
      artifacts: dedupedAccepted,
      artifact_status: dedupedAccepted.length === 0 && rejected.length > 0 ? allRejectedStatus : (rejected.length > 0 ? 'partial_rejected' : 'ready'),
      artifact_manifest: buildManifestEntries(dedupedAccepted),
      ...(rejection ? { artifact_rejection: rejection } : {}),
    };
  }

  if (!deliveryPayload?.ok) {
    return { artifacts: [], artifact_status: 'none', artifact_manifest: [] };
  }

  // Build report artifact from the FULL redacted output BEFORE any 16,000-char display truncation.
  const fullOutput = String(deliveryPayload.output ?? '').trim();
  if (!fullOutput) {
    return { artifacts: [], artifact_status: 'none', artifact_manifest: [] };
  }
  const p = String(task ?? '').trim();
  const request = p.split('\n\n', 1)[0];
  const wantsReport = /^\/(?:deep|research)\b/i.test(request)
    || (requireReportRequest
      ? /\b(?:create|write|export|attach|send|save)\s+(?:(?:me|a|an|the|as|this)\s+)*(?:report|file|markdown|document|pdf|html)\b|(?:أنشئ|اكتب|أرسل|صدّر)\s+(?:لي\s+)?(?:تقرير|ملف)/iu.test(request)
      : /\b(?:report|file|markdown|doc)\b|تقرير|ملف/i.test(p)
        || shouldAutoDeliverDocument({ prompt: p, replyText: fullOutput, depthMode }));
  if (requireReportRequest && !wantsReport) {
    return { artifacts: [], artifact_status: 'none', artifact_manifest: [] };
  }
  // O(1) length pre-check before allocating a Uint8Array via TextEncoder.
  if (wantsReport && fullOutput.length > maxBytes * maxArtifacts) {
    return {
      artifacts: [],
      artifact_status: 'rejected_oversized',
      artifact_manifest: [],
      artifact_rejection: {
        status: 'rejected_oversized',
        reason: 'artifact_too_large',
        filename: 'research-report.md',
        bytes: fullOutput.length,
        max_bytes: maxBytes,
        max_total_bytes: maxBytes * maxArtifacts,
      },
    };
  }
  const rawBytes = utf8ByteLength(fullOutput);
  // Reject wildly oversized reports before running regex redaction so huge strings never overflow the regex stack.
  if (wantsReport && rawBytes > maxBytes * maxArtifacts) {
    return {
      artifacts: [],
      artifact_status: 'rejected_oversized',
      artifact_manifest: [],
      artifact_rejection: {
        status: 'rejected_oversized',
        reason: 'artifact_too_large',
        filename: 'research-report.md',
        bytes: rawBytes,
        max_bytes: maxBytes,
        max_total_bytes: maxBytes * maxArtifacts,
      },
    };
  }
  const fullRedacted = redactLargeText(fullOutput, secrets);
  const fullBytes = utf8ByteLength(fullRedacted);

  const single = maybeBuildResearchReportArtifact(fullRedacted, {
    prompt: task,
    depthMode: requireReportRequest && depthMode === 'balanced' ? 'document' : depthMode,
    sources,
    images,
    arabic,
  });
  if (single) {
    single.bytes = decodeArtifactBase64(single.base64, maxBytes)?.byteLength ?? fullBytes;
    return {
      artifacts: [single],
      artifact_status: 'ready',
      artifact_manifest: buildManifestEntries([single]),
    };
  }

  // If maybeBuildResearchReportArtifact returned null, check whether it was due to size cap!
  if (wantsReport && fullBytes > maxBytes) {
    const parts = splitUtf8ByBytes(fullRedacted, maxBytes);
    if (parts.length <= maxArtifacts) {
      const splitArtifacts = parts.map((chunk, idx) => ({
        filename: `research-report-part${idx + 1}.md`,
        mimeType: 'text/markdown; charset=utf-8',
        base64: utf8ToBase64(chunk),
        bytes: utf8ByteLength(chunk),
        required: true,
      }));
      return {
        artifacts: splitArtifacts,
        artifact_status: 'split',
        artifact_manifest: buildManifestEntries(splitArtifacts),
        split_parts: splitArtifacts.length,
        total_bytes: fullBytes,
      };
    }
    return {
      artifacts: [],
      artifact_status: 'rejected_oversized',
      artifact_manifest: [],
      artifact_rejection: {
        status: 'rejected_oversized',
        reason: 'artifact_too_large',
        filename: 'research-report.md',
        bytes: fullBytes,
        max_bytes: maxBytes,
        max_total_bytes: maxBytes * maxArtifacts,
      },
    };
  }

  return { artifacts: [], artifact_status: 'none', artifact_manifest: [] };
}

export function attachPreparedArtifacts(base, prepared) {
  if (!prepared) return base;
  return {
    ...base,
    ...(prepared.artifacts?.length ? { artifacts: prepared.artifacts } : {}),
    ...(prepared.artifact_manifest?.length ? { artifact_manifest: prepared.artifact_manifest } : {}),
    ...(prepared.artifact_rejection ? { artifact_rejection: prepared.artifact_rejection } : {}),
  };
}
