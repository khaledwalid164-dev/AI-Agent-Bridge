// Budgeted album all-media analysis (expand-2102, gate-off).
//
// Album aggregation carried every item as a reference but ingress
// understood exactly one (the primary); the rest were metadata lines.
// This module analyzes the carried non-primary items under a strict
// budget so a 10-item album cannot become 10 unbounded free-tier
// provider spends: exact-'1' TELEGRAM_ALBUM_ALL_MEDIA on top of the
// existing TELEGRAM_ALBUM_AGGREGATION gate (enabling aggregation
// alone must not silently multiply spend), at most
// TELEGRAM_ALBUM_ANALYSIS_MAX_ITEMS attempted items (default 4,
// clamped 1..10), a total charged-byte cap (default 40MiB, clamped
// 1..80MiB), concurrency <= 2, per-item text cap, total context cap.
// Every item gets an honest status — analyzed |
// analyzed_primary | reference_only:<reason> | unreadable:<reason> —
// budget exhaustion is labelled, never silent. Unknown-size items
// are reference-only: charging them 0 would break the byte budget,
// and processTelegramMedia's own download cap is not a budget.
// Pure orchestration: the caller injects analyzeItem(media) (ingress
// passes processTelegramMedia), so this is mock-testable at $0.

export const ALBUM_ANALYSIS_DEFAULT_MAX_ITEMS = 4;
export const ALBUM_ANALYSIS_DEFAULT_MAX_BYTES = 40 * 1024 * 1024;
export const ALBUM_ANALYSIS_MAX_CONCURRENCY = 2;
const PER_ITEM_TEXT_CAP = 3000;
const CONTEXT_CAP = 12000;
const SAFE_DOWNLOAD_BYTES = Math.floor(19.5 * 1024 * 1024);
const CREDENTIAL_NAME = /(^|\/)\.env(\..*)?$|\.env(\..*)?$|\.(pem|key|p12|pfx|kdbx|keystore|jks)$|(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..*)?$|(^|\/)(\.npmrc|\.netrc|\.git-credentials|credentials(\..*)?|secrets?(\..*)?)$/i;

export function isTelegramAlbumAllMediaEnabled(env = {}) {
  return env?.TELEGRAM_ALBUM_AGGREGATION === '1'
    && env?.TELEGRAM_ALBUM_ALL_MEDIA === '1';
}

export function albumAnalysisBudget(env = {}) {
  const maxItems = Math.max(1, Math.min(10,
    Math.trunc(Number(env.TELEGRAM_ALBUM_ANALYSIS_MAX_ITEMS))
      || ALBUM_ANALYSIS_DEFAULT_MAX_ITEMS));
  const maxBytes = Math.max(1024 * 1024, Math.min(80 * 1024 * 1024,
    Math.trunc(Number(env.TELEGRAM_ALBUM_ANALYSIS_MAX_BYTES))
      || ALBUM_ANALYSIS_DEFAULT_MAX_BYTES));
  return { maxItems, maxBytes, concurrency: ALBUM_ANALYSIS_MAX_CONCURRENCY };
}

function itemMedia(item) {
  // __album items carry media_reference; aggregate items carry media.
  return item?.media ?? item?.media_reference ?? null;
}
function derivedText(understood) {
  const text = understood?.transcript || understood?.image_description
    || understood?.document_excerpt || understood?.thumbnail_description || '';
  return String(text).trim().slice(0, PER_ITEM_TEXT_CAP);
}

// album: __album payload or aggregateTelegramAlbum result.
// primaryFileId: the item ingress already understood (not re-spent).
export async function analyzeTelegramAlbumItems({
  album, env = {}, primaryFileId = null, analyzeItem,
} = {}) {
  const items = Array.isArray(album?.items) ? album.items : [];
  const budget = albumAnalysisBudget(env);
  const results = items.map((item, index) => {
    const media = itemMedia(item) ?? {};
    return {
      index: index + 1,
      message_id: item?.message_id ?? null,
      type: media.type ?? 'unknown',
      file_name: media.file_name ?? null,
      file_size: typeof media.file_size === 'number' && Number.isFinite(media.file_size) && media.file_size >= 0
        ? media.file_size
        : null,
      status: 'reference_only', reason: 'not_attempted', text: null,
      _media: media,
    };
  });
  let attempted = 0;
  let chargedBytes = 0;
  const queue = [];
  for (const result of results) {
    const media = result._media;
    if (primaryFileId && media.file_id === primaryFileId) {
      result.status = 'analyzed_primary'; result.reason = null; continue;
    }
    if (!media.file_id || media.type === 'text') { result.reason = 'no_file_id'; continue; }
    if (CREDENTIAL_NAME.test(String(media.file_name ?? '').toLowerCase())) {
      result.reason = 'credential_refused'; continue;
    }
    if (result.file_size == null || !Number.isFinite(result.file_size) || result.file_size < 0) { result.reason = 'unknown_size'; continue; }
    if (result.file_size > SAFE_DOWNLOAD_BYTES) {
      result.reason = 'oversized_reference'; continue;
    }
    if (attempted >= budget.maxItems
      || chargedBytes + result.file_size > budget.maxBytes) {
      result.reason = 'budget_exhausted'; continue;
    }
    attempted += 1;
    chargedBytes += result.file_size;
    queue.push(result);
  }
  // Bounded-concurrency pool; results stay in album order.
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const result = queue[cursor]; cursor += 1;
      try {
        const understood = await analyzeItem(result._media);
        const text = derivedText(understood);
        if (text && !understood?.media_unreadable) {
          result.status = 'analyzed'; result.reason = null; result.text = text;
        } else if (text) {
          // Partial (e.g. thumbnail-only): surface text, stay honest.
          result.status = 'analyzed'; result.text = text;
          result.reason = `partial:${understood.media_unreadable_reason || 'unreadable'}`;
        } else {
          result.status = 'unreadable';
          result.reason = understood?.media_unreadable_reason || 'no_derived_text';
        }
      } catch {
        result.status = 'unreadable'; result.reason = 'analysis_failed';
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(budget.concurrency, queue.length) }, worker));
  for (const result of results) delete result._media;
  const analyzed = results.filter(r => r.status === 'analyzed').length;
  const lines = results.map(result => {
    const label = `${result.index}. [${result.status}${result.reason ? `:${result.reason}` : ''}] ${result.type}`
      + `${result.file_name ? `: ${result.file_name}` : ''}`
      + `${result.file_size != null ? ` (${result.file_size} bytes)` : ''}`;
    return result.text ? `${label}\n${result.text}` : label;
  });
  const context = (`[Album all-media analysis: ${analyzed} analyzed, `
    + `${attempted} attempted, ${chargedBytes} bytes charged of `
    + `${budget.maxBytes} budget; reference_only/unreadable items were `
    + `NOT read — do not invent their contents]\n${lines.join('\n')}`)
    .slice(0, CONTEXT_CAP);
  return {
    items: results,
    analyzed_count: analyzed,
    attempted_count: attempted,
    charged_bytes: chargedBytes,
    budget,
    context,
  };
}
