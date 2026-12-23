// End-to-end async execution glue for Wave 5/6 Telegram life commands:
//   - Keyless public APIs: /fx, /weather, /define, /paper, /holiday, /nasa, /country
//   - DO SQLite reminders (B25 privacy-safe): /remind, /reminders, /remind delete <id>
//   - Deterministic 512x512 XSS-safe SVG stickers: /sticker (delivered as attachment)
// Extracted here so src/ingress.mjs stays strictly under its line & byte ratchets.

import { formatPublicApiResult, runPublicApiCommand } from './public-apis-toolkit.mjs';
import {
  collectDueReminders,
  createReminder,
  deleteReminder,
  listReminders,
} from './telegram-reminders.mjs';
import { detectUserLanguage, getLocalizedCopy } from './telegram-language.mjs';
import { redactSensitiveText } from './security.mjs';

const PUBLIC_API_COMMANDS = new Set(['weather', 'fx', 'define', 'paper', 'holiday', 'nasa', 'country']);
const REMINDER_COMMANDS = new Set(['remind', 'reminders']);

export function isTelegramLifeCommand(cmdPlane) {
  if (!cmdPlane || !cmdPlane.handled) return false;
  if (cmdPlane.command === 'sticker' && cmdPlane.sticker?.content) return true;
  if (cmdPlane.pendingAsync === true && (PUBLIC_API_COMMANDS.has(cmdPlane.command) || REMINDER_COMMANDS.has(cmdPlane.command))) {
    return true;
  }
  return false;
}

export function resolveDoSql(doState) {
  if (!doState) return null;
  if (typeof doState.exec === 'function' || typeof doState.prepare === 'function') return doState;
  if (typeof doState?.ctx?.storage?.sql?.exec === 'function' || typeof doState?.ctx?.storage?.sql?.prepare === 'function') {
    return doState.ctx.storage.sql;
  }
  if (typeof doState?.storage?.sql?.exec === 'function' || typeof doState?.storage?.sql?.prepare === 'function') {
    return doState.storage.sql;
  }
  if (typeof doState?.sql?.exec === 'function' || typeof doState?.sql?.prepare === 'function') {
    return doState.sql;
  }
  return null;
}

function sqlHasRemindersTable(sql) {
  try {
    if (typeof sql.prepare === 'function') {
      const rows = sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_reminders' LIMIT 1").all();
      return rows.length > 0;
    }
    if (typeof sql.exec === 'function') {
      const cursor = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='telegram_reminders' LIMIT 1");
      const rows = typeof cursor?.toArray === 'function' ? cursor.toArray() : [];
      return rows.length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

export async function executeTelegramLifeCommand({
  cmdPlane,
  env = {},
  doState = null,
  userId = '',
  chatId = '',
  threadId = null,
  messageId = null,
  isOwner = false,
  arabic = false,
  text = '',
  langMeta = null,
  deps = {},
} = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sendReply = deps.sendReply;
  const sendMultipart = deps.sendMultipart;
  const now = typeof deps.now === 'number' ? deps.now : Date.now();
  const resolvedLang = langMeta ?? detectUserLanguage(text, { fallbackCode: arabic ? 'ar' : 'en' });
  const langCode = resolvedLang?.code || (arabic ? 'ar' : 'en');
  const isArabic = langCode === 'ar' || arabic;

  const reply = async (msgText) => {
    if (typeof sendReply !== 'function') return false;
    return Boolean(await sendReply(env, chatId, msgText, threadId, messageId));
  };

  if (!cmdPlane?.handled) return { handled: false, delivered: false };

  // 1. Keyless Public APIs (/fx, /weather, /define, /paper, /holiday, /nasa, /country)
  if (PUBLIC_API_COMMANDS.has(cmdPlane.command) && cmdPlane.pendingAsync && cmdPlane.parsed) {
    try {
      const result = await runPublicApiCommand(cmdPlane.parsed, { fetchImpl, now });
      const formatted = result?.ok
        ? formatPublicApiResult(result, { arabic: isArabic })
        : getLocalizedCopy(langCode, 'api_failed', {
          kind: result?.kind ?? cmdPlane.command,
          error: redactSensitiveText(result?.error ?? 'unknown', [], 180),
        });
      const delivered = await reply(formatted);
      return { handled: true, kind: 'public_api', command: cmdPlane.command, result, text: formatted, delivered };
    } catch (err) {
      const errText = getLocalizedCopy(langCode, 'api_failed', {
        kind: cmdPlane.command,
        error: redactSensitiveText(err?.message ?? String(err), [], 180),
      });
      const delivered = await reply(errText);
      return { handled: true, kind: 'public_api', command: cmdPlane.command, ok: false, text: errText, delivered };
    }
  }

  // 2. Reminders (/remind create|delete, /reminders list)
  if (REMINDER_COMMANDS.has(cmdPlane.command) && cmdPlane.pendingAsync && cmdPlane.parsed) {
    const parsed = cmdPlane.parsed;
    const isGuest = !isOwner;
    const sql = resolveDoSql(doState);

    if (parsed.action === 'create') {
      let res = null;
      if (typeof doState?.createReminder === 'function') {
        res = await Promise.resolve(doState.createReminder({
          userId,
          chatId,
          text: parsed.text,
          dueAt: parsed.dueAt,
          isGuest,
          explicitCommand: true,
          now,
        }));
      } else if (sql) {
        res = createReminder(sql, {
          userId,
          chatId,
          text: parsed.text,
          dueAt: parsed.dueAt,
          isGuest,
          explicitCommand: true,
          now,
        });
      } else {
        const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: false, text: msg, delivered };
      }

      if (!res?.ok) {
        const msg = res?.reason === 'guest_explicit_command_required'
          ? getLocalizedCopy(langCode, 'reminder_guest_denied')
          : getLocalizedCopy(langCode, 'api_failed', { kind: 'remind', error: res?.reason || 'invalid' });
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: false, result: res, text: msg, delivered };
      }

      const r = res.reminder;
      const msg = getLocalizedCopy(langCode, 'reminder_saved', {
        id: r.id,
        text: r.text,
        schedule: parsed.scheduleLabel || new Date(r.due_at).toISOString(),
        dueIso: new Date(r.due_at).toISOString(),
      });
      const delivered = await reply(msg);
      return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: true, reminder: r, text: msg, delivered };
    }

    if (parsed.action === 'list') {
      let rows = null;
      if (typeof doState?.listReminders === 'function') {
        rows = await Promise.resolve(doState.listReminders({ userId, chatId }));
      } else if (sql) {
        rows = listReminders(sql, { userId, chatId });
      } else {
        const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: false, text: msg, delivered };
      }

      const list = Array.isArray(rows) ? rows : [];
      const msg = list.length === 0
        ? getLocalizedCopy(langCode, 'reminder_empty')
        : [
          getLocalizedCopy(langCode, 'reminder_list_header', { count: list.length }),
          ...list.map((r, i) => `${i + 1}. [${r.id}] ${r.text} — ${new Date(Number(r.due_at)).toISOString()}`),
        ].join('\n');
      const delivered = await reply(msg);
      return { handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: true, reminders: list, text: msg, delivered };
    }

    if (parsed.action === 'delete') {
      let res = null;
      if (typeof doState?.deleteReminder === 'function') {
        res = await Promise.resolve(doState.deleteReminder({ userId, chatId, id: parsed.id }));
      } else if (sql) {
        res = deleteReminder(sql, { userId, chatId, id: parsed.id });
      } else {
        const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'remind', action: 'delete', ok: false, text: msg, delivered };
      }

      const msg = res?.deleted
        ? getLocalizedCopy(langCode, 'reminder_deleted', { id: parsed.id })
        : getLocalizedCopy(langCode, 'reminder_not_found', { id: parsed.id });
      const delivered = await reply(msg);
      return { handled: true, kind: 'reminder', command: 'remind', action: 'delete', ok: Boolean(res?.ok), deleted: Boolean(res?.deleted), text: msg, delivered };
    }
  }

  // 3. SVG Sticker attachment delivery (/sticker)
  if (cmdPlane.command === 'sticker' && cmdPlane.sticker?.content) {
    const sticker = cmdPlane.sticker;
    const bytes = new TextEncoder().encode(sticker.content);
    const caption = getLocalizedCopy(langCode, 'sticker_delivered', {
      width: sticker.width,
      height: sticker.height,
      theme: sticker.theme,
      filename: sticker.filename,
    });
    let sent = false;
    if (typeof sendMultipart === 'function') {
      const fields = {
        chat_id: chatId,
        caption,
        ...(threadId != null ? { message_thread_id: threadId } : {}),
        ...(messageId != null ? { reply_to_message_id: messageId } : {}),
      };
      sent = Boolean(await sendMultipart(env, 'sendDocument', fields, 'document', bytes, sticker.filename, sticker.mime || 'image/svg+xml'));
    }
    if (sent) {
      return { handled: true, kind: 'sticker', command: 'sticker', sticker, ok: true, delivered: true, text: caption };
    }
    const failMsg = getLocalizedCopy(langCode, 'sticker_failed', { filename: sticker.filename });
    await reply(failMsg);
    return { handled: true, kind: 'sticker', command: 'sticker', sticker, ok: false, delivered: false, text: failMsg };
  }

  // Fallback for any other command
  const delivered = await reply(cmdPlane.text);
  return { handled: true, kind: 'text', command: cmdPlane.command, text: cmdPlane.text, delivered };
}

export async function flushDueTelegramReminders({
  env = {},
  doState = null,
  sendReply = null,
  now = Date.now(),
  limit = 25,
} = {}) {
  const sql = resolveDoSql(doState);
  if (!sql || typeof sendReply !== 'function') return { fired: 0, skipped: 'unavailable' };
  // Zero idle rowsWritten: never touch schema or write when no reminders table exists.
  if (!sqlHasRemindersTable(sql)) return { fired: 0, skipped: 'no_table' };
  const due = collectDueReminders(sql, { now, limit });
  if (!due.length) return { fired: 0 };
  let sentCount = 0;
  for (const r of due) {
    const ok = await Promise.resolve(sendReply(env, r.chat_id, `Reminder: ${r.text}`)).catch(() => false);
    if (ok) sentCount += 1;
  }
  return { fired: due.length, delivered: sentCount };
}
