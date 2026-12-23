// Shared workspace DO routing and UTF-8 byte-bounded sync catch-up contract (B09, B36, B38).
const utf8Encoder = new TextEncoder();

export const CATCHUP_MAX_JSON_BYTES = 240 * 1024; // 245,760 B headroom under 262,144 B client cap
const WORKSPACE_ENV_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const WORKSPACE_HEADER_RE = /^[A-Za-z0-9_-]{1,48}$/;

export function normalizeWorkspaceId(raw) {
  const s = String(raw ?? '').trim().replace(/^ws:/, '');
  return s && WORKSPACE_HEADER_RE.test(s) ? s : null;
}

export function resolveWorkspaceDoName(env = {}, request = null, boundWorkspace = null) {
  const explicit = String(env?.BRIDGE_WORKSPACE_ID ?? env?.BRIDGE_DO_NAME ?? '').trim();
  if (explicit && WORKSPACE_ENV_RE.test(explicit)) return explicit;
  if (env?.BRIDGE_MULTI_WORKSPACE === '1') {
    const bound = normalizeWorkspaceId(boundWorkspace);
    if (bound) return `ws:${bound}`;
    if (request?.headers?.get) {
      const headerWs = String(request.headers.get('x-bridge-workspace') ?? '').trim();
      if (headerWs && WORKSPACE_HEADER_RE.test(headerWs)) return `ws:${headerWs}`;
    }
  }
  return 'project';
}

export function checkWorkspaceBinding(env = {}, request = null, boundWorkspace = null) {
  const requestedRaw = request?.headers?.get ? String(request.headers.get('x-bridge-workspace') ?? '').trim() : '';
  const boundRaw = String(boundWorkspace ?? env?.BRIDGE_TOKEN_WORKSPACE ?? env?.BRIDGE_WORKSPACE_ID ?? env?.BRIDGE_DO_NAME ?? '').trim();
  if (!boundRaw) return { ok: true, workspace: requestedRaw && env?.BRIDGE_MULTI_WORKSPACE === '1' && WORKSPACE_HEADER_RE.test(requestedRaw) ? requestedRaw : null };
  const boundNorm = boundRaw.replace(/^ws:/, '');
  if (requestedRaw && requestedRaw !== boundNorm) {
    return { ok: false, status: 403, error: 'workspace_mismatch', bound_workspace: boundNorm, requested_workspace: requestedRaw };
  }
  return { ok: true, workspace: boundNorm };
}

export function utf8JsonByteLength(value) {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

export function parseCatchupQuery(searchParams) {
  const rawSince = searchParams?.get?.('since_seq') ?? searchParams?.get?.('sinceSeq') ?? 0;
  const parsedSince = Number(rawSince);
  const since_seq = Number.isFinite(parsedSince) && parsedSince > 0 ? Math.trunc(parsedSince) : 0;
  const rawLimit = Number(searchParams?.get?.('limit') ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 50;
  const rawMode = String(searchParams?.get?.('mode') ?? '').trim().toLowerCase();
  const mode = rawMode || null;
  const topic = searchParams?.get?.('topic') || null;
  const isCatchup = mode === 'catchup' || since_seq > 0;
  return { mode: isCatchup ? 'catchup' : mode, since_seq, limit, topic, isCatchup };
}

function truncateOversizedRow(row, maxRowBytes) {
  const msg = typeof row?.message === 'string' ? row.message : '';
  const originalBytes = utf8Encoder.encode(msg).byteLength;
  const chars = Array.from(msg);
  let low = 0;
  let high = chars.length;
  let best = { ...row, message: '', truncated: true, original_bytes: originalBytes };
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = { ...row, message: chars.slice(0, mid).join(''), truncated: true, original_bytes: originalBytes };
    if (utf8JsonByteLength(candidate) <= maxRowBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function paginateCatchupByUtf8Bytes(
  rows,
  {
    safeSince = 0,
    safeLimit = 50,
    maxJsonBytes = CATCHUP_MAX_JSON_BYTES,
    streamEpoch = null,
    hasMoreFromDb = false,
  } = {},
) {
  const list = Array.isArray(rows) ? rows : [];
  const cap = Math.min(500, Math.max(1, Math.trunc(Number(safeLimit) || 50)));
  const byteCap = Math.max(512, Math.trunc(Number(maxJsonBytes) || CATCHUP_MAX_JSON_BYTES));
  const messages = [];
  let deferred = false;
  const buildEnvelope = (items, hasMore) => {
    const lastSeq = items.length && Number.isFinite(Number(items[items.length - 1]?.seq))
      ? Number(items[items.length - 1].seq)
      : safeSince;
    return {
      messages: items,
      next_since_seq: lastSeq,
      has_more: Boolean(hasMore),
      ...(streamEpoch ? { stream_epoch: streamEpoch } : {}),
    };
  };

  for (let i = 0; i < list.length; i += 1) {
    if (messages.length >= cap) {
      deferred = true;
      break;
    }
    const item = list[i];
    messages.push(item);
    const remainingMore = hasMoreFromDb || i < list.length - 1;
    if (utf8JsonByteLength(buildEnvelope(messages, true)) > byteCap) {
      messages.pop();
      if (messages.length === 0) {
        const envelopeOverhead = utf8JsonByteLength(buildEnvelope([], true)) + 128;
        const maxRowBytes = Math.max(256, byteCap - envelopeOverhead);
        messages.push(truncateOversizedRow(item, maxRowBytes));
        if (remainingMore) deferred = true;
        break;
      }
      deferred = true;
      break;
    }
  }

  return buildEnvelope(messages, deferred || hasMoreFromDb);
}

export function validateCatchupPayload(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_catchup_payload', reason: 'not_an_object' };
  }
  if (raw.ok === false) {
    return {
      ok: false,
      error: 'invalid_catchup_payload',
      reason: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : 'ok_false',
    };
  }
  if (raw.error) {
    return {
      ok: false,
      error: 'invalid_catchup_payload',
      reason: typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : 'upstream_error',
    };
  }
  if (!Array.isArray(raw.messages)) {
    return { ok: false, error: 'invalid_catchup_payload', reason: 'missing_messages_array' };
  }
  if (
    raw.next_since_seq !== undefined
    && raw.next_since_seq !== null
    && (typeof raw.next_since_seq !== 'number' || !Number.isFinite(raw.next_since_seq) || raw.next_since_seq < 0)
  ) {
    return { ok: false, error: 'invalid_catchup_payload', reason: 'invalid_next_since_seq' };
  }
  if (raw.stream_epoch !== undefined && raw.stream_epoch !== null && typeof raw.stream_epoch !== 'string') {
    return { ok: false, error: 'invalid_catchup_payload', reason: 'invalid_stream_epoch' };
  }
  if (raw.has_more !== undefined && typeof raw.has_more !== 'boolean') {
    return { ok: false, error: 'invalid_catchup_payload', reason: 'invalid_has_more' };
  }
  return { ok: true, error: null, reason: null };
}

export function normalizeCatchupResponse(raw, query, { streamEpoch = null, maxJsonBytes = CATCHUP_MAX_JSON_BYTES } = {}) {
  if (!query?.isCatchup) return raw;
  if (raw == null || typeof raw !== 'object') {
    return { error: 'invalid_catchup_response' };
  }
  if (!Array.isArray(raw) && raw.error) {
    return raw;
  }
  if (Array.isArray(raw)) {
    const filtered = raw
      .filter(item => {
        if (!item || typeof item !== 'object') return false;
        return typeof item.seq === 'number' ? item.seq > query.since_seq : true;
      })
      .sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
    return paginateCatchupByUtf8Bytes(filtered, {
      safeSince: query.since_seq,
      safeLimit: query.limit,
      maxJsonBytes,
      streamEpoch,
      hasMoreFromDb: filtered.length > query.limit,
    });
  }
  const validation = validateCatchupPayload(raw);
  if (!validation.ok) {
    return { ok: false, error: validation.error };
  }
  return paginateCatchupByUtf8Bytes(raw.messages, {
    safeSince: query.since_seq,
    safeLimit: query.limit,
    maxJsonBytes,
    streamEpoch: raw.stream_epoch ?? streamEpoch,
    hasMoreFromDb: Boolean(raw.has_more),
  });
}
