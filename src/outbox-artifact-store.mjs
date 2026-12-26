// Durable partial-delivery outbox state + server-side completion fingerprint helpers (B02 + B14 + B01 schema).
// Pure JS (zero Node-only imports) so it runs synchronously inside DO transactionSync in both workerd and Node.

import { MAX_ARTIFACTS, decodeArtifactBase64, normalizeArtifacts } from './telegram-artifacts.mjs';
import { redactSensitiveText } from './security.mjs';

const MAX_PERSISTED_ARTIFACT_BYTES = 512 * 1024;
const TEXT_ARTIFACT_MIME_RE = /^(?:text\/|application\/(?:json|sql|xml|javascript|typescript|x-python|x-yaml|yaml))/i;
const TEXT_ARTIFACT_EXT_RE = /\.(?:txt|md|csv|json|html|css|js|mjs|ts|py|ya?ml|sql|xml|svg)$/i;

// Compact FIPS 180-4 SHA-256 (synchronous, Worker-safe, zero deps).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new TextEncoder().encode(String(input ?? ''));
  const len = bytes.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const ror = (x, n) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function isTextArtifact(filename = '', mimeType = '') {
  return TEXT_ARTIFACT_MIME_RE.test(mimeType) || TEXT_ARTIFACT_EXT_RE.test(filename);
}

export function extractArtifactMetaList(rawArtifacts) {
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
  const normalized = normalizeArtifacts(rawArtifacts);
  return normalized.map((art, i) => ({
    part: i + 1,
    part_index: i,
    filename: art.filename,
    mimeType: art.mimeType,
    kind: art.kind,
    required: art.required !== false,
    sha256: sha256HexSync(art.bytes),
    byteLength: art.bytes.byteLength,
  }));
}

export function computeArtifactsFingerprint(rawArtifacts) {
  const meta = Array.isArray(rawArtifacts) && rawArtifacts.length > 0 && rawArtifacts[0]?.sha256
    ? rawArtifacts.map(a => ({ filename: a.filename, sha256: a.sha256, byteLength: a.byteLength }))
    : extractArtifactMetaList(rawArtifacts).map(a => ({ filename: a.filename, sha256: a.sha256, byteLength: a.byteLength }));
  if (!meta.length) return null;
  return sha256HexSync(JSON.stringify(meta));
}

export function computeServerOutputFingerprint({
  outputText = '',
  artifacts = [],
  leaseGeneration = 0,
} = {}) {
  const meta = Array.isArray(artifacts) && artifacts.length > 0 && artifacts[0]?.sha256
    ? artifacts.map(a => ({ filename: a.filename, sha256: a.sha256, byteLength: a.byteLength }))
    : extractArtifactMetaList(artifacts).map(a => ({ filename: a.filename, sha256: a.sha256, byteLength: a.byteLength }));
  const gen = Number.isFinite(Number(leaseGeneration)) ? Math.trunc(Number(leaseGeneration)) : 0;
  return sha256HexSync(JSON.stringify({
    output_text: String(outputText ?? ''),
    artifacts: meta,
    lease_generation: gen,
  }));
}

export function buildPersistedArtifactEntries(rawArtifacts, { secrets = [], priorEntries = [] } = {}) {
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return Array.isArray(priorEntries) ? priorEntries : [];
  const priorList = Array.isArray(priorEntries) ? priorEntries : [];
  const hasPlaceholders = rawArtifacts.some(item =>
    item && typeof item === 'object' && (item.missing_payload === true || (item.persisted === false && typeof item.base64 !== 'string')),
  );
  const items = hasPlaceholders
    ? rawArtifacts.slice(0, MAX_ARTIFACTS).map((raw, i) => ({ raw, art: typeof raw?.base64 === 'string' ? normalizeArtifacts([raw], { maxFiles: 1 })[0] ?? null : null, i }))
    : normalizeArtifacts(rawArtifacts).map((art, i) => ({ raw: rawArtifacts[i], art, i }));

  return items.map(({ raw, art, i }) => {
    const part = Number.isInteger(raw?.part) && raw.part > 0 ? raw.part : i + 1;
    const partIndex = Number.isInteger(raw?.part_index) && raw.part_index >= 0 ? raw.part_index : part - 1;
    if (!art) {
      const prior = priorList.find(p =>
        p && typeof p === 'object' && (
          (raw?.sha256 && p.sha256 && p.sha256 === raw.sha256 && (!raw.filename || p.filename === raw.filename)) ||
          (p.part === part && (!raw?.filename || p.filename === raw.filename)) ||
          (p.part_index === partIndex && (!raw?.filename || p.filename === raw.filename))
        )
      ) || null;
      return {
        part,
        part_index: partIndex,
        filename: raw?.filename ?? prior?.filename ?? `artifact-${part}.bin`,
        mimeType: raw?.mimeType ?? prior?.mimeType ?? 'application/octet-stream',
        kind: raw?.kind ?? prior?.kind ?? 'document',
        required: raw?.required !== undefined ? raw.required !== false : (prior?.required !== false),
        sha256: raw?.sha256 ?? prior?.sha256 ?? null,
        byteLength: raw?.byteLength ?? prior?.byteLength ?? null,
        fingerprint: raw?.fingerprint ?? prior?.fingerprint ?? null,
        persisted: false,
        status: prior?.status ?? raw?.status ?? 'too_large',
        message_id: prior?.message_id ?? raw?.message_id ?? null,
        error: prior?.error ?? raw?.error ?? 'artifact_too_large_for_replay',
      };
    }

    const originalWithinCap = art.bytes.byteLength <= MAX_PERSISTED_ARTIFACT_BYTES;
    let finalBytes = art.bytes;
    let contentRedacted = null;
    if (originalWithinCap && isTextArtifact(art.filename, art.mimeType)) {
      const decoded = new TextDecoder().decode(art.bytes);
      const redacted = redactSensitiveText(decoded, secrets, MAX_PERSISTED_ARTIFACT_BYTES);
      contentRedacted = redacted;
      finalBytes = new TextEncoder().encode(redacted);
    }

    const sha256 = sha256HexSync(finalBytes);
    const byteLength = finalBytes.byteLength;
    const prior = priorList.find(p =>
      p && typeof p === 'object' && (
        (p.sha256 && p.sha256 === sha256 && p.filename === art.filename) ||
        (p.part === part && p.filename === art.filename && p.byteLength === byteLength) ||
        (p.part_index === partIndex && p.filename === art.filename)
      )
    ) || null;
    if (prior?.content_redacted != null) contentRedacted = prior.content_redacted;

    const withinCap = byteLength <= MAX_PERSISTED_ARTIFACT_BYTES;
    const priorBase64 = typeof prior?.base64 === 'string' && withinCap
      ? (() => {
          const decodedPrior = decodeArtifactBase64(prior.base64);
          return decodedPrior && decodedPrior.byteLength <= MAX_PERSISTED_ARTIFACT_BYTES ? prior.base64 : null;
        })()
      : null;
    let base64 = priorBase64;
    if (base64 == null && withinCap) {
      base64 = bytesToBase64(finalBytes);
    }
    const persisted = base64 !== null;
    // Keep content_redacted bounded under MAX_PERSISTED_ARTIFACT_BYTES (required by wave4b test).
    const safeContentRedacted = persisted && contentRedacted !== null
      && new TextEncoder().encode(String(contentRedacted)).byteLength <= MAX_PERSISTED_ARTIFACT_BYTES
      ? String(contentRedacted)
      : null;

    return {
      part,
      part_index: partIndex,
      filename: art.filename,
      mimeType: art.mimeType,
      kind: art.kind,
      required: art.required !== false,
      sha256,
      byteLength,
      fingerprint: prior?.fingerprint ?? sha256.slice(0, 16),
      persisted,
      status: prior?.status ?? 'pending',
      message_id: prior?.message_id ?? null,
      error: prior?.error ?? null,
      ...(persisted ? {} : { persisted_reason: 'exceeds_inline_cap' }),
      ...(safeContentRedacted !== null ? { content_redacted: safeContentRedacted } : {}),
      ...(base64 !== null ? { base64 } : {}),
    };
  });
}

export function mergeArtifactStates(persistedEntries, returnedStates = []) {
  const base = Array.isArray(persistedEntries) ? persistedEntries : [];
  const updates = Array.isArray(returnedStates) ? returnedStates : [];
  if (!base.length) return updates.map(s => ({ ...s }));
  if (!updates.length) return base.map(e => ({ ...e }));

  return base.map((entry) => {
    const match = updates.find(u => {
      if (!u || typeof u !== 'object') return false;
      if (entry.filename && u.filename && u.filename !== entry.filename) return false;
      if (entry.fingerprint && u.fingerprint && u.fingerprint === entry.fingerprint) return true;
      if (entry.part != null && u.part != null && u.part === entry.part) return true;
      if (entry.part_index != null && u.part_index != null && u.part_index === entry.part_index) return true;
      return false;
    }) || null;
    if (!match) return { ...entry };
    const nextStatus = entry.status === 'sent'
      ? 'sent'
      : entry.status === 'ambiguous'
        ? 'ambiguous'
        : (match.status || entry.status || 'pending');
    return {
      ...entry,
      part_index: entry.part_index ?? match.part_index ?? (entry.part != null ? entry.part - 1 : null),
      fingerprint: entry.fingerprint ?? match.fingerprint ?? null,
      persisted: entry.persisted !== undefined ? entry.persisted : (match.persisted !== undefined ? match.persisted : undefined),
      required: match.required !== undefined ? match.required !== false : entry.required !== false,
      status: nextStatus,
      message_id: match.message_id ?? entry.message_id ?? null,
      error: nextStatus === 'sent' ? null : (match.error ?? entry.error ?? null),
    };
  });
}

export function parsePersistedOutboxState(row) {
  if (!row || typeof row !== 'object') {
    return { artifacts: [], artifactStates: [], artifactsFingerprint: null, textSent: false, textMessageIds: [] };
  }
  let parsed = [];
  if (typeof row.artifacts_json === 'string' && row.artifacts_json.trim()) {
    try {
      const val = JSON.parse(row.artifacts_json);
      if (Array.isArray(val)) parsed = val;
    } catch { parsed = []; }
  }
  let textMessageIds = [];
  if (typeof row.text_message_ids_json === 'string' && row.text_message_ids_json.trim()) {
    try {
      const val = JSON.parse(row.text_message_ids_json);
      if (Array.isArray(val)) textMessageIds = val;
    } catch { textMessageIds = []; }
  }
  const artifacts = parsed
    .filter(a => a && typeof a === 'object')
    .map((a, idx) => {
      const hasContent = typeof a.base64 === 'string' || typeof a.content_redacted === 'string';
      const part = Number.isInteger(a.part) && a.part > 0 ? a.part : idx + 1;
      const part_index = Number.isInteger(a.part_index) && a.part_index >= 0 ? a.part_index : part - 1;
      if (!hasContent) {
        return {
          part,
          part_index,
          filename: a.filename,
          mimeType: a.mimeType || 'application/octet-stream',
          kind: a.kind || 'document',
          required: a.required !== false,
          sha256: a.sha256 ?? null,
          byteLength: a.byteLength ?? null,
          fingerprint: a.fingerprint ?? null,
          status: a.status ?? 'pending',
          error: a.error ?? null,
          persisted: false,
          missing_payload: true,
        };
      }
      const encodedFallback = typeof a.base64 === 'string'
        ? null
        : new TextEncoder().encode(String(a.content_redacted ?? ''));
      const fallbackWithinCap = encodedFallback !== null && encodedFallback.byteLength <= MAX_PERSISTED_ARTIFACT_BYTES;
      if (encodedFallback !== null && !fallbackWithinCap) {
        return {
          part,
          part_index,
          filename: a.filename,
          mimeType: a.mimeType || 'application/octet-stream',
          kind: a.kind || 'document',
          required: a.required !== false,
          sha256: a.sha256 ?? null,
          byteLength: a.byteLength ?? encodedFallback.byteLength,
          fingerprint: a.fingerprint ?? null,
          status: a.status ?? 'pending',
          error: a.error ?? null,
          persisted: false,
          missing_payload: true,
        };
      }
      return {
        part,
        part_index,
        filename: a.filename,
        mimeType: a.mimeType || 'application/octet-stream',
        required: a.required !== false,
        sha256: a.sha256 ?? null,
        byteLength: a.byteLength ?? null,
        fingerprint: a.fingerprint ?? null,
        persisted: a.persisted !== false,
        base64: typeof a.base64 === 'string'
          ? a.base64
          : bytesToBase64(encodedFallback),
      };
    });
  return {
    artifacts,
    artifactStates: parsed,
    artifactsFingerprint: row.artifacts_fingerprint || null,
    textSent: Number(row.text_sent ?? 0) === 1 || row.text_sent === true,
    textMessageIds,
  };
}

export function allRequiredPartsSent(artifactStates = [], textSent = false) {
  if (!textSent) return false;
  for (const state of artifactStates) {
    if (state && state.required !== false && state.status !== 'sent') return false;
  }
  return true;
}

export const MAX_PERSIST_BYTES = MAX_PERSISTED_ARTIFACT_BYTES;

// FIX-11: Explicit artifact persistence contract without raising the 512 KiB cap.
export function describeOutboxArtifactContract(entry = {}) {
  const byteLength = Number.isFinite(Number(entry?.byteLength)) ? Number(entry.byteLength) : null;
  const persisted = Boolean(entry?.persisted);
  const oversized = !persisted && byteLength !== null && byteLength > MAX_PERSISTED_ARTIFACT_BYTES;
  return {
    max_persist_bytes: MAX_PERSISTED_ARTIFACT_BYTES,
    persisted,
    status: oversized ? 'oversized_requires_resubmit' : (persisted ? 'persisted' : (entry?.status || 'oversized_requires_resubmit')),
    sha256: entry?.sha256 ?? null,
    byteLength,
    part: entry?.part ?? null,
    part_index: entry?.part_index ?? null,
    filename: entry?.filename ?? null,
    delivered: entry?.status === 'sent',
  };
}

export function filterUndeliveredArtifactParts(entries = [], deliveredParts = []) {
  const deliveredSet = new Set(
    (Array.isArray(deliveredParts) ? deliveredParts : [])
      .map((p) => (typeof p === 'object' && p !== null ? (p.sha256 || p.fingerprint || p.part) : p))
      .filter((v) => v !== null && v !== undefined && v !== ''),
  );
  const list = Array.isArray(entries) ? entries : [];
  const remaining = [];
  const skipped = [];
  const oversized = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const isSent = entry.status === 'sent'
      || (entry.sha256 && deliveredSet.has(entry.sha256))
      || (entry.fingerprint && deliveredSet.has(entry.fingerprint))
      || (entry.part != null && deliveredSet.has(entry.part));
    if (isSent) {
      skipped.push(entry);
      continue;
    }
    const contract = describeOutboxArtifactContract(entry);
    if (contract.status === 'oversized_requires_resubmit') {
      oversized.push({ ...entry, contract });
      continue;
    }
    remaining.push(entry);
  }
  return { remaining, skipped, oversized, max_persist_bytes: MAX_PERSISTED_ARTIFACT_BYTES };
}

function parseFiniteByteLength(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function getRequiredResubmitParts(artifactStates = []) {
  const list = Array.isArray(artifactStates) ? artifactStates : [];
  const required = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.status === 'sent' || entry.status === 'ambiguous') continue;
    const byteLength = parseFiniteByteLength(entry.byteLength);
    const exceedsCap = byteLength !== null && byteLength > MAX_PERSIST_BYTES;
    const notPersisted = entry.persisted === false || entry.status === 'too_large';
    if (!exceedsCap && !notPersisted) continue;
    required.push({
      part: entry.part ?? null,
      part_index: entry.part_index ?? (entry.part != null ? entry.part - 1 : null),
      filename: entry.filename ?? null,
      sha256: entry.sha256 ?? null,
      byteLength,
      max_persist_bytes: MAX_PERSIST_BYTES,
      reason: 'exceeds_inline_cap',
    });
  }
  return required;
}

function findMatchingArtifactEntryIndex(entries, raw) {
  const rawSha = typeof raw?.sha256 === 'string' && raw.sha256.trim() ? raw.sha256.trim().toLowerCase() : null;
  const rawFilename = typeof raw?.filename === 'string' && raw.filename.trim() ? raw.filename.trim() : null;
  if (rawSha) {
    const exactWithName = rawFilename
      ? entries.findIndex((e) => e.sha256 && String(e.sha256).toLowerCase() === rawSha && e.filename === rawFilename)
      : -1;
    if (exactWithName >= 0) return exactWithName;
    const exactSha = entries.findIndex((e) => e.sha256 && String(e.sha256).toLowerCase() === rawSha);
    if (exactSha >= 0) return exactSha;
  }
  const hasPart = Number.isInteger(raw?.part);
  const hasPartIndex = Number.isInteger(raw?.part_index);
  if (hasPart || hasPartIndex) {
    const idx = entries.findIndex((e) => {
      const partMatches = (hasPart && e.part === raw.part)
        || (hasPartIndex && (e.part_index === raw.part_index || (e.part != null && e.part - 1 === raw.part_index)));
      if (!partMatches) return false;
      if (rawFilename && e.filename && e.filename !== rawFilename) return false;
      return true;
    });
    if (idx >= 0) return idx;
  }
  return -1;
}

export function mergeResubmittedArtifactParts(existingEntries = [], resubmittedArtifacts = [], { secrets = [] } = {}) {
  const entries = (Array.isArray(existingEntries) ? existingEntries : [])
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({ ...e }));
  const accepted = [];
  const skipped_sent = [];
  const rejected = [];
  const mismatched = [];
  const acceptedIndices = new Set();
  const secretList = Array.isArray(secrets) ? secrets : [];

  for (const raw of (Array.isArray(resubmittedArtifacts) ? resubmittedArtifacts : [])) {
    if (!raw || typeof raw !== 'object') {
      rejected.push({ reason: 'invalid_artifact', part: null, part_index: null, filename: null, sha256: null });
      continue;
    }
    const matchIdx = findMatchingArtifactEntryIndex(entries, raw);
    if (matchIdx < 0) {
      rejected.push({
        part: raw.part ?? null,
        part_index: raw.part_index ?? (raw.part != null ? raw.part - 1 : null),
        filename: raw.filename ?? null,
        sha256: raw.sha256 ?? null,
        reason: 'no_matching_entry',
      });
      continue;
    }
    const entry = entries[matchIdx];
    if (entry.status === 'sent' || entry.status === 'ambiguous') {
      skipped_sent.push({
        part: entry.part ?? null,
        part_index: entry.part_index ?? (entry.part != null ? entry.part - 1 : null),
        filename: entry.filename ?? null,
        sha256: entry.sha256 ?? null,
        status: entry.status,
        reason: entry.status === 'sent' ? 'already_sent' : 'ambiguous_delivery',
      });
      continue;
    }
    if (acceptedIndices.has(matchIdx)) {
      rejected.push({
        part: entry.part ?? null,
        part_index: entry.part_index ?? (entry.part != null ? entry.part - 1 : null),
        filename: entry.filename ?? raw.filename ?? null,
        sha256: raw.sha256 ?? entry.sha256 ?? null,
        reason: 'duplicate_resubmit',
      });
      continue;
    }
    const decodedBytes = decodeArtifactBase64(raw.base64);
    if (!decodedBytes) {
      rejected.push({
        part: entry.part ?? null,
        part_index: entry.part_index ?? (entry.part != null ? entry.part - 1 : null),
        filename: entry.filename ?? raw.filename ?? null,
        sha256: raw.sha256 ?? entry.sha256 ?? null,
        reason: 'invalid_base64',
      });
      continue;
    }

    const filename = entry.filename ?? raw.filename ?? `artifact-${entry.part ?? 1}.bin`;
    const mimeType = raw.mimeType || raw.mime_type || entry.mimeType || 'application/octet-stream';
    const rawSha256 = sha256HexSync(decodedBytes);
    const expectedSha = typeof entry.sha256 === 'string' && entry.sha256.trim() ? entry.sha256.trim().toLowerCase() : null;
    const declaredSha = typeof raw.sha256 === 'string' && raw.sha256.trim() ? raw.sha256.trim().toLowerCase() : null;

    let finalBytes = decodedBytes;
    let redactedSha256 = null;
    const withinCapRaw = decodedBytes.byteLength <= MAX_PERSIST_BYTES;
    if (secretList.length > 0 && isTextArtifact(filename, mimeType)) {
      if (withinCapRaw) {
        const decodedText = new TextDecoder().decode(decodedBytes);
        const redactedText = redactSensitiveText(decodedText, secretList, MAX_PERSIST_BYTES);
        finalBytes = new TextEncoder().encode(redactedText);
        redactedSha256 = sha256HexSync(finalBytes);
      }
    }

    const expectedMatches = !expectedSha
      || expectedSha === rawSha256
      || (redactedSha256 !== null && expectedSha === redactedSha256);
    const declaredMatches = !declaredSha
      || declaredSha === rawSha256
      || (redactedSha256 !== null && declaredSha === redactedSha256);
    if (!expectedMatches || !declaredMatches) {
      const mismatch = {
        part: entry.part ?? null,
        part_index: entry.part_index ?? (entry.part != null ? entry.part - 1 : null),
        filename,
        expected_sha256: expectedSha ?? declaredSha,
        actual_sha256: rawSha256,
        reason: 'sha256_mismatch',
      };
      mismatched.push(mismatch);
      rejected.push(mismatch);
      continue;
    }

    if (!withinCapRaw && secretList.length > 0 && isTextArtifact(filename, mimeType)) {
      const decodedText = new TextDecoder().decode(decodedBytes);
      const safeMax = Math.max(decodedText.length * 3, MAX_PERSIST_BYTES);
      finalBytes = new TextEncoder().encode(redactSensitiveText(decodedText, secretList, safeMax));
    }

    const finalSha256 = sha256HexSync(finalBytes);
    const withinCap = finalBytes.byteLength <= MAX_PERSIST_BYTES;
    const verifiedSha = finalSha256;
    const part = entry.part ?? null;
    const partIndex = entry.part_index ?? (part != null ? part - 1 : null);
    acceptedIndices.add(matchIdx);
    accepted.push({
      part,
      part_index: partIndex,
      filename,
      mimeType,
      kind: entry.kind || raw.kind || 'document',
      required: entry.required !== false,
      sha256: verifiedSha,
      byteLength: finalBytes.byteLength,
      fingerprint: entry.fingerprint ?? verifiedSha.slice(0, 16),
      persisted: withinCap,
      transient: !withinCap,
      base64: bytesToBase64(finalBytes),
    });

    if (!withinCap) {
      const nextEntry = { ...entry };
      delete nextEntry.base64;
      delete nextEntry.content_redacted;
      nextEntry.persisted = false;
      nextEntry.persisted_reason = 'exceeds_inline_cap';
      nextEntry.sha256 = finalSha256;
      nextEntry.byteLength = nextEntry.byteLength ?? finalBytes.byteLength;
      entries[matchIdx] = nextEntry;
    } else if (typeof entry.base64 !== 'string') {
      entries[matchIdx] = {
        ...entry,
        persisted: true,
        sha256: finalSha256,
        byteLength: finalBytes.byteLength,
        base64: bytesToBase64(finalBytes),
      };
    }
  }

  return { entries, accepted, skipped_sent, rejected, mismatched };
}

export function ensureWave4bSchema(sql) {
  const addCol = (table, col, def) => {
    try {
      const cols = sql.exec(`PRAGMA table_info(${table})`).toArray();
      if (cols.length && !cols.some(c => c.name === col)) {
        sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    } catch { /* non-fatal: optional migration table or column absent in minimal test schema */ }
  };
  // B02: durable per-part outbox state
  addCol('delivery_outbox', 'artifacts_json', 'TEXT');
  addCol('delivery_outbox', 'artifacts_fingerprint', 'TEXT');
  addCol('delivery_outbox', 'text_sent', 'INTEGER NOT NULL DEFAULT 0');
  addCol('delivery_outbox', 'text_message_ids_json', 'TEXT');
  // B14: server-side completion fingerprint
  addCol('jobs', 'output_fingerprint', 'TEXT');
  // B25: persistent privacy opt-in columns
  addCol('client_profiles', 'memory_opt_in', 'INTEGER NOT NULL DEFAULT 0');
  addCol('client_profiles', 'retention_days', 'INTEGER NOT NULL DEFAULT 30');
  addCol('client_profiles', 'memory_opt_in_at', 'INTEGER');
  // B01: missing SQLite indexes for prune & polling hot paths
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_live_chat_messages_created ON live_chat_messages(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_hitl_approvals_expires ON hitl_approvals(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_telegram_inbox_status_updated ON telegram_inbox(status, updated_at)',
    'CREATE INDEX IF NOT EXISTS idx_telegram_album_buffer_status_updated ON telegram_album_buffer(status, updated_at)',
    'CREATE INDEX IF NOT EXISTS idx_provider_health_updated ON provider_health(updated_at)',
    'CREATE INDEX IF NOT EXISTS idx_client_memory_notes_expires ON client_memory_notes(expires_at)',
  ];
  for (const stmt of indexes) {
    try { sql.exec(stmt); } catch { /* non-fatal: optional index target table absent in minimal test schema */ }
  }
}

export async function executeDrainPendingDeliveries(state, {
  now = Date.now(),
  limit = 10,
  selectEligibleOutboxBatch,
  deliverReplyTarget,
  redactSensitiveText: redactOpt = redactSensitiveText,
  safeJsonParse,
} = {}) {
  const redact = typeof redactOpt === 'function' ? redactOpt : redactSensitiveText;
  if (state.controlMode() !== 'RUNNING') {
    return { drained: 0, sent: 0, failed: 0, ambiguous: 0, skipped: 0, resubmit_required_parts: [] };
  }
  const { rows: pending, orphanSkipped } = selectEligibleOutboxBatch(state.ctx.storage.sql, { cutoffMs: now - 60_000, limit });
  let drained = 0; let sent = 0; let failed = 0; let ambiguous = 0; let skipped = orphanSkipped;
  const resubmitRequiredParts = [];
  for (const row of pending) {
    if (state.controlMode() !== 'RUNNING') break;
    const replyTarget = row.reply_target || row.job_reply_target || null;
    if (!replyTarget) { skipped += 1; continue; }
    const claimed = state.claimDeliveryIntent(row.id, now);
    if (!claimed) continue;
    const payload = safeJsonParse(row.payload_json, {});
    const rawTask = payload?.task ?? row.job_key;
    const taskSummary = redact(String(rawTask).replace(/[\r\n]+/g, ' '), state.sensitiveValues ?? []).slice(0, 180);
    const parsedRes = safeJsonParse(row.result_json, row.result_json);
    const rawOutput = typeof parsedRes === 'string'
      ? parsedRes
      : (parsedRes != null ? JSON.stringify(parsedRes) : (row.last_error || ''));
    const resultSummary = redact(String(rawOutput), state.sensitiveValues ?? [], 16000);
    const persisted = parsePersistedOutboxState(row);
    const retryBody = {
      ...(persisted.artifacts.length ? { artifacts: persisted.artifacts } : {}),
      ...(persisted.artifactStates.length ? { artifact_states: persisted.artifactStates } : {}),
      text_sent: persisted.textSent,
      sent_message_ids: persisted.textMessageIds,
    };
    let replyStatus;
    try {
      replyStatus = await deliverReplyTarget({
        env: state.env,
        replyTarget,
        idempotencyKey: row.job_key,
        taskSummary,
        resultSummary,
        ok: row.job_status === 'succeeded',
        provider: row.provider ?? row.target_agent ?? 'bridge',
        jobStatus: row.job_status,
        body: retryBody,
        trustedAuthorAgent: row.target_agent ?? null,
        secrets: state.sensitiveValues ?? [],
        state,
      });
    } catch (err) {
      replyStatus = {
        delivered: false,
        ambiguous: true,
        error: redact(String(err?.message ?? err), state.sensitiveValues ?? [], 200),
      };
    }
    const mergedStates = mergeArtifactStates(persisted.artifactStates, replyStatus?.artifact_states ?? []);
    const requiredResubmit = getRequiredResubmitParts(mergedStates);
    if (requiredResubmit.length) resubmitRequiredParts.push(...requiredResubmit);
    const nextTextSent = Boolean(persisted.textSent || replyStatus?.text_sent === true || replyStatus?.text_delivered === true || replyStatus?.delivered === true);
    const nextMsgIds = Array.isArray(replyStatus?.sent_message_ids) && replyStatus.sent_message_ids.length ? replyStatus.sent_message_ids : persisted.textMessageIds;
    const hasAmbiguousPart = mergedStates.some(s => s && s.required !== false && s.status === 'ambiguous');
    const allSent = replyStatus?.delivered === true && allRequiredPartsSent(mergedStates, nextTextSent);
    const mark = allSent ? 'sent' : (replyStatus?.ambiguous || hasAmbiguousPart) ? 'ambiguous' : 'failed';
    const safeError = mark === 'sent'
      ? null
      : (replyStatus?.error != null ? redact(String(replyStatus.error), state.sensitiveValues ?? [], 200) : null);
    state.saveDeliveryProgress(row.id, {
      status: mark,
      error: safeError,
      artifactStates: mergedStates,
      artifactsFingerprint: persisted.artifactsFingerprint,
      textSent: nextTextSent,
      textMessageIds: nextMsgIds,
    }, Date.now());
    if (mark === 'sent') sent += 1;
    else if (mark === 'ambiguous') ambiguous += 1;
    else failed += 1;
    drained += 1;
  }
  return { drained, sent, failed, ambiguous, skipped, resubmit_required_parts: resubmitRequiredParts };
}
