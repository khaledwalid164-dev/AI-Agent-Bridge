// Durable bounded per-chat Telegram context in BridgeState SQLite (migration 0016).
// Persists rolling conversation summary + last N turns (text + task strictly
// separated from short-lived expiring media references) in 1 coalesced row write
// per turn so context survives Worker cold starts & DO eviction.

import { isTopicResetOrStatusCommand, messageReferencesMedia } from './telegram-context.mjs';
import { sanitizeExtractedMemory } from './client-intelligence.mjs';
import { redactSensitiveText } from './security.mjs';
import { safeJsonParse } from './worker-helpers.mjs';

export const DURABLE_SUMMARY_CAP = 4000;
export const DURABLE_LINE_CAP = 200;
export const DURABLE_TURN_TEXT_CAP = 1800;
export const DURABLE_MAX_TURNS = 10;
export const DURABLE_MAX_TASKS = 10;
export const DURABLE_MAX_MEDIA = 4;
export const DURABLE_CONTEXT_TTL_MS = 30 * 24 * 3600 * 1000;
export const DURABLE_MEDIA_TTL_MS = 10 * 60 * 1000;

function cleanTurnText(value, sensitiveValues = [], maxLen = DURABLE_TURN_TEXT_CAP) {
  const withoutControls = String(value ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  const sanitized = sanitizeExtractedMemory(withoutControls, Math.min(maxLen, 1000));
  if (!sanitized) return '';
  return redactSensitiveText(sanitized, sensitiveValues, maxLen).slice(0, maxLen).trim();
}

function cleanSummaryText(value, sensitiveValues = [], cap = DURABLE_SUMMARY_CAP) {
  const lines = String(value ?? '').split('\n').map(line => cleanTurnText(line, sensitiveValues, DURABLE_TURN_TEXT_CAP)).filter(Boolean);
  return lines.join('\n').slice(0, cap);
}

export function foldSummary(prev, turns, cap = DURABLE_SUMMARY_CAP) {
  const lines = (Array.isArray(turns) ? turns : []).map((t) => {
    const body = String(t?.content ?? t?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, DURABLE_LINE_CAP);
    return body ? `${t.role === 'assistant' ? 'A' : 'U'}: ${body}` : '';
  }).filter(Boolean);
  const joined = [String(prev ?? '').trim(), ...lines].filter(Boolean).join('\n');
  if (joined.length <= cap) return joined;
  const cut = joined.slice(joined.length - cap);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < cap / 2 ? cut.slice(nl + 1) : cut;
}

function pruneEntries(list, now, ttlMs, maxItems) {
  return (Array.isArray(list) ? list : [])
    .filter((item) => item && Number.isFinite(Number(item.ts)) && (now - Number(item.ts)) <= ttlMs)
    .slice(-maxItems);
}

export function recordDurableChatTurn(sql, {
  userId,
  chatId,
  role = 'user',
  text = '',
  task = null,
  media = null,
  messageId = null,
  now = Date.now(),
  sensitiveValues = [],
} = {}) {
  const uid = String(userId ?? '').trim().slice(0, 128);
  const cid = String(chatId ?? '').trim().slice(0, 128);
  if (!uid || !cid) return { recorded: false, reason: 'missing_identity' };
  const safeRole = role === 'assistant' ? 'assistant' : 'user';
  const cleanText = cleanTurnText(text, sensitiveValues, DURABLE_TURN_TEXT_CAP);
  const cleanTask = cleanTurnText(task, sensitiveValues, DURABLE_TURN_TEXT_CAP);
  const hasMedia = Boolean(media && media.type && media.type !== 'text');

  if (!cleanText && !cleanTask && !hasMedia) {
    return { recorded: false, reason: 'empty_turn' };
  }

  try {
    const existing = sql.exec(
      'SELECT summary_text, recent_turns_json, active_tasks_json, media_refs_json, turn_count, expires_at FROM telegram_chat_context WHERE user_id=? AND chat_id=?',
      uid, cid,
    ).toArray()[0] ?? null;

    const expired = existing && Number(existing.expires_at) <= now;
    let summary = expired ? '' : cleanSummaryText(existing?.summary_text ?? '', sensitiveValues, DURABLE_SUMMARY_CAP);
    let turns = expired ? [] : pruneEntries(safeJsonParse(existing?.recent_turns_json, []), now, DURABLE_CONTEXT_TTL_MS, DURABLE_MAX_TURNS);
    let tasks = expired ? [] : pruneEntries(safeJsonParse(existing?.active_tasks_json, []), now, DURABLE_CONTEXT_TTL_MS, DURABLE_MAX_TASKS);
    let mediaRefs = expired ? [] : pruneEntries(safeJsonParse(existing?.media_refs_json, []), now, DURABLE_MEDIA_TTL_MS, DURABLE_MAX_MEDIA);
    let turnCount = expired ? 0 : Math.max(0, Number(existing?.turn_count ?? 0));

    if (safeRole === 'user' && cleanText && isTopicResetOrStatusCommand(cleanText)) {
      mediaRefs = [];
    }

    if (cleanText) {
      turns.push({
        role: safeRole,
        content: cleanText,
        ts: now,
        ...(messageId != null ? { msg_id: String(messageId).slice(0, 64) } : {}),
      });
      turnCount += 1;
      if (turns.length > DURABLE_MAX_TURNS) {
        const overflow = turns.slice(0, turns.length - DURABLE_MAX_TURNS);
        summary = foldSummary(summary, overflow, DURABLE_SUMMARY_CAP);
        turns = turns.slice(-DURABLE_MAX_TURNS);
      }
    }

    if (cleanTask) {
      tasks.push({
        task: cleanTask,
        ts: now,
        ...(messageId != null ? { msg_id: String(messageId).slice(0, 64) } : {}),
      });
      if (tasks.length > DURABLE_MAX_TASKS) tasks = tasks.slice(-DURABLE_MAX_TASKS);
    }

    if (hasMedia) {
      mediaRefs.push({
        media_type: String(media.type).slice(0, 32),
        file_name: media.file_name ? String(media.file_name).slice(0, 128) : null,
        file_id: media.file_id ? String(media.file_id).slice(0, 256) : null,
        readable: !media.media_unreadable,
        reason: media.media_unreadable_reason ? String(media.media_unreadable_reason).slice(0, 64) : null,
        ts: now,
      });
      if (mediaRefs.length > DURABLE_MAX_MEDIA) mediaRefs = mediaRefs.slice(-DURABLE_MAX_MEDIA);
    }

    // Bound absolute lifetime so sliding turns cannot keep summary_text alive indefinitely.
    const existingExpiry = existing && !expired && Number.isFinite(Number(existing.expires_at))
      ? Number(existing.expires_at)
      : null;
    const expiresAt = existingExpiry != null
      ? Math.min(existingExpiry, now + DURABLE_CONTEXT_TTL_MS)
      : (now + DURABLE_CONTEXT_TTL_MS);
    sql.exec(
      `INSERT INTO telegram_chat_context(user_id, chat_id, summary_text, recent_turns_json, active_tasks_json, media_refs_json, turn_count, updated_at, expires_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(user_id, chat_id) DO UPDATE SET
         summary_text=excluded.summary_text,
         recent_turns_json=excluded.recent_turns_json,
         active_tasks_json=excluded.active_tasks_json,
         media_refs_json=excluded.media_refs_json,
         turn_count=excluded.turn_count,
         updated_at=excluded.updated_at,
         expires_at=excluded.expires_at`,
      uid, cid, summary, JSON.stringify(turns), JSON.stringify(tasks), JSON.stringify(mediaRefs), turnCount, now, expiresAt,
    );
    return { recorded: true, turn_count: turnCount, summary_length: summary.length };
  } catch {
    return { recorded: false, reason: 'sql_error' };
  }
}

export function loadDurableChatContext(sql, {
  userId,
  chatId,
  currentText = '',
  messageType = 'text',
  isStatusOrCommand = false,
  now = Date.now(),
} = {}) {
  const uid = String(userId ?? '').trim().slice(0, 128);
  const cid = String(chatId ?? '').trim().slice(0, 128);
  if (!uid || !cid) {
    return { summary: '', recent_turns: [], active_tasks: [], media_refs: [], turn_count: 0 };
  }
  try {
    const row = sql.exec(
      'SELECT summary_text, recent_turns_json, active_tasks_json, media_refs_json, turn_count, expires_at FROM telegram_chat_context WHERE user_id=? AND chat_id=?',
      uid, cid,
    ).toArray()[0] ?? null;
    if (!row || Number(row.expires_at) <= now) {
      return { summary: '', recent_turns: [], active_tasks: [], media_refs: [], turn_count: 0 };
    }
    const turns = pruneEntries(safeJsonParse(row.recent_turns_json, []), now, DURABLE_CONTEXT_TTL_MS, DURABLE_MAX_TURNS);
    const tasks = pruneEntries(safeJsonParse(row.active_tasks_json, []), now, DURABLE_CONTEXT_TTL_MS, DURABLE_MAX_TASKS);
    const reset = isStatusOrCommand || (messageType === 'text' && isTopicResetOrStatusCommand(currentText));
    const includeMedia = !reset && (messageType !== 'text' || messageReferencesMedia(currentText));
    const mediaRefs = includeMedia
      ? pruneEntries(safeJsonParse(row.media_refs_json, []), now, DURABLE_MEDIA_TTL_MS, DURABLE_MAX_MEDIA)
      : [];
    return {
      summary: cleanSummaryText(row.summary_text ?? '', [], DURABLE_SUMMARY_CAP),
      recent_turns: turns,
      active_tasks: tasks,
      media_refs: mediaRefs,
      turn_count: Math.max(0, Number(row.turn_count ?? 0)),
    };
  } catch {
    return { summary: '', recent_turns: [], active_tasks: [], media_refs: [], turn_count: 0 };
  }
}

export function pruneExpiredDurableChatContext(sql, now = Date.now()) {
  try {
    return sql.exec('DELETE FROM telegram_chat_context WHERE expires_at <= ?', now).rowsWritten ?? 0;
  } catch {
    return 0;
  }
}
