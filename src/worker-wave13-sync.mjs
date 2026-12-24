// Wave 13 sync safety helpers: unified ACK shape and catch-up query contract.
import { paginateCatchupByUtf8Bytes } from './sync-catchup.mjs';

export function formatPostLiveChatResult(row, { deduped = false } = {}) {
  if (!row || typeof row !== 'object' || row.conflict || row.ok === false) return row;
  return {
    ...row,
    ok: true,
    id: row.id,
    seq: row.seq,
    ...(deduped ? { deduped: true } : {}),
  };
}

function toRows(result) {
  if (Array.isArray(result)) return result;
  if (result && typeof result.toArray === 'function') return result.toArray();
  return [];
}

export function readLiveChatPrunedFloor(sql) {
  let tableReadable = false;
  for (const key of ['pruned_sync_floor_seq', 'live_chat_pruned_floor_seq']) {
    try {
      const result = sql.exec(`SELECT value FROM bridge_meta WHERE key = '${key}'`);
      tableReadable = true;
      const value = toRows(result)[0]?.value;
      if (value === null || value === undefined || value === '') continue;
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    } catch {
      // Missing bridge_meta table/key means try the legacy key/fallback to none.
    }
  }
  return tableReadable ? 0 : null;
}

export function queryLiveChatCatchup(sql, { since_seq = 0, limit = 100, mode = null, topic = null, streamEpoch = null } = {}) {
  const safeSince = Math.max(0, Math.trunc(Number(since_seq) || 0));
  const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
  const cleanTopic = typeof topic === 'string' && topic.length > 0 ? topic : null;
  const prunedFloorSeq = readLiveChatPrunedFloor(sql);
  const query = cleanTopic
    ? 'SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? AND topic = ? ORDER BY seq ASC LIMIT ?'
    : 'SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? ORDER BY seq ASC LIMIT ?';
  const params = cleanTopic ? [safeSince, cleanTopic, safeLimit + 1] : [safeSince, safeLimit + 1];
  const rows = toRows(sql.exec(query, ...params));
  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
  return paginateCatchupByUtf8Bytes(pageRows, {
    safeSince,
    safeLimit,
    streamEpoch,
    hasMoreFromDb: hasMore,
    prunedFloorSeq,
    topic: cleanTopic,
  });
}
