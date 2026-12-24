// End-to-end async execution glue for Wave 5/6 Telegram life commands:
//   - Keyless public APIs: /fx, /weather, /define, /paper, /holiday, /nasa, /country
//   - DO SQLite reminders (B25 privacy-safe): /remind, /reminders, /remind delete <id>
//   - Deterministic 512x512 XSS-safe SVG stickers: /sticker (delivered as attachment)
// Extracted here so src/ingress.mjs stays strictly under its line & byte ratchets.

import { formatPublicApiResult, runPublicApiCommand } from './public-apis-toolkit.mjs';
import {
  getTelegramUpdateReceipt,
  markTelegramReceiptReply,
  recordTelegramEffectReceipt,
} from './telegram-receipts.mjs';
import {
  MAX_REMINDER_RETRIES,
  REMINDER_RETRY_BASE_MS,
  REMINDER_STUCK_SENDING_MS,
  claimReminderWithLease,
  countReminders,
  createReminder,
  deleteReminder,
  fairPickRemindersByChat,
  listAmbiguousReminders,
  listDuePendingReminders,
  listReminders,
  markReminderFired,
  markReminderSendFailed,
  parseTelegramReminderCommand,
  resolveAmbiguousReminder,
  sweepStuckSendingReminders,
} from './telegram-reminders.mjs';
import { detectUserLanguage, getLocalizedCopy } from './telegram-language.mjs';
import { redactSensitiveText } from './security.mjs';

const PUBLIC_API_COMMANDS = new Set(['weather', 'fx', 'define', 'paper', 'holiday', 'nasa', 'country']);
const REMINDER_COMMANDS = new Set(['remind', 'reminders']);

export const LIFE_RATE_LIMIT_MAX_REQUESTS = 12;
export const LIFE_RATE_LIMIT_WINDOW_MS = 60_000;
export const LIFE_RATE_LIMIT_MAX_KEYS = 2_000;

const lifeRateLimitBuckets = new Map();

export function clearLifeRateLimits() {
  lifeRateLimitBuckets.clear();
}

export function checkLifeCommandRateLimit({
  userId = '',
  chatId = '',
  now = Date.now(),
  maxRequests = LIFE_RATE_LIMIT_MAX_REQUESTS,
  windowMs = LIFE_RATE_LIMIT_WINDOW_MS,
} = {}) {
  const key = `${String(userId || 'anon')}:${String(chatId || 'unknown')}`;
  const cutoff = now - windowMs;

  if (lifeRateLimitBuckets.size >= LIFE_RATE_LIMIT_MAX_KEYS) {
    for (const [k, timestamps] of lifeRateLimitBuckets) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) lifeRateLimitBuckets.delete(k);
      else lifeRateLimitBuckets.set(k, fresh);
    }
    while (lifeRateLimitBuckets.size >= LIFE_RATE_LIMIT_MAX_KEYS) {
      const oldestKey = lifeRateLimitBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      lifeRateLimitBuckets.delete(oldestKey);
    }
  }

  const prev = lifeRateLimitBuckets.get(key) ?? [];
  const active = prev.filter((t) => t > cutoff);
  if (active.length >= maxRequests) {
    const oldest = active[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    lifeRateLimitBuckets.set(key, active);
    return { allowed: false, retryAfterSec, remaining: 0, limit: maxRequests };
  }

  active.push(now);
  if (lifeRateLimitBuckets.has(key)) lifeRateLimitBuckets.delete(key);
  lifeRateLimitBuckets.set(key, active);
  return { allowed: true, retryAfterSec: 0, remaining: maxRequests - active.length, limit: maxRequests };
}

const RATE_LIMIT_COPY = Object.freeze({
  en: (s) => `Rate limit reached. Please wait ${s}s before sending another life command.`,
  ar: (s) => `تم بلوغ الحد المؤقت للطلبات. يرجى الانتظار ${s} ثانية قبل المحاولة مرة أخرى.`,
  fr: (s) => `Limite de requêtes atteinte. Veuillez patienter ${s}s avant de réessayer.`,
  es: (s) => `Límite de solicitudes alcanzado. Espera ${s}s antes de volver a intentarlo.`,
  de: (s) => `Anfragelimit erreicht. Bitte warte ${s}s vor dem nächsten Versuch.`,
  ru: (s) => `Достигнут лимит запросов. Подождите ${s} с перед следующей попыткой.`,
  tr: (s) => `İstek sınırına ulaşıldı. Tekrar denemeden önce ${s} sn bekleyin.`,
  pt: (s) => `Limite de solicitações atingido. Aguarde ${s}s antes de tentar novamente.`,
  it: (s) => `Limite di richieste raggiunto. Attendi ${s}s prima di riprovare.`,
  zh: (s) => `已达到请求频率限制，请等待 ${s} 秒后再试。`,
  ja: (s) => `リクエスト制限に達しました。${s}秒待ってから再試行してください。`,
  ko: (s) => `요청 한도에 도달했습니다. ${s}초 후 다시 시도하세요.`,
  hi: (s) => `अनुरोध सीमा समाप्त हो गई। कृपया ${s} सेकंड बाद पुनः प्रयास करें।`,
  ur: (s) => `درخواستوں کی حد پوری ہو گئی۔ براہ کرم ${s} سیکنڈ انتظار کریں۔`,
  fa: (s) => `به محدودیت درخواست رسیدید. لطفاً ${s} ثانیه صبر کنید.`,
  he: (s) => `הגעת למגבלת הבקשות. אנא המתן ${s} שניות ונסה שוב.`,
  el: (s) => `Φτάσατε το όριο αιτημάτων. Περιμένετε ${s} δευτ. πριν δοκιμάσετε ξανά.`,
  th: (s) => `ถึงขีดจำกัดคำขอแล้ว โปรดรอ ${s} วินาทีก่อนลองใหม่`,
  id: (s) => `Batas permintaan tercapai. Harap tunggu ${s} detik sebelum mencoba lagi.`,
  nl: (s) => `Aanvraaglimiet bereikt. Wacht ${s}s voordat je het opnieuw probeert.`,
  pl: (s) => `Osiągnięto limit zapytań. Poczekaj ${s}s przed kolejną próbą.`,
});

const REMINDER_PREFIXES = Object.freeze({
  en: 'Reminder',
  ar: 'تذكير',
  fr: 'Rappel',
  es: 'Recordatorio',
  de: 'Erinnerung',
  ru: 'Напоминание',
  tr: 'Hatırlatıcı',
  pt: 'Lembrete',
  it: 'Promemoria',
  zh: '提醒',
  ja: 'リマインダー',
  ko: '알림',
  hi: 'रिमाइंडर',
  ur: 'یاد دہانی',
  fa: 'یادآور',
  he: 'תזכורת',
  el: 'Υπενθύμιση',
  th: 'แจ้งเตือน',
  id: 'Pengingat',
  nl: 'Herinnering',
  pl: 'Przypomnienie',
});

function formatRateLimitNotice(langCode, retryAfterSec) {
  const code = String(langCode ?? 'en').trim().toLowerCase().split(/[-_]/)[0];
  const fn = RATE_LIMIT_COPY[code] ?? RATE_LIMIT_COPY.en;
  return fn(retryAfterSec);
}

export function getReminderPrefix(langCode) {
  const code = String(langCode ?? 'en').trim().toLowerCase().split(/[-_]/)[0];
  return REMINDER_PREFIXES[code] ?? REMINDER_PREFIXES.en;
}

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

export function isLifeRateLimitExempt(cmdPlane) {
  if (!cmdPlane?.handled) return false;
  const cmd = String(cmdPlane.command ?? '').toLowerCase();
  const action = String(cmdPlane.parsed?.action ?? cmdPlane.action ?? '').toLowerCase();
  if ((cmd === 'remind' || cmd === 'reminders') && action === 'delete') return true;
  if (cmd === 'mydata' && (action === 'delete' || action === 'export')) return true;
  if (cmd === 'memory' && action === 'off') return true;
  return false;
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
  from = null,
  hintLang = null,
  update = null,
  deps = {},
} = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const sendReply = deps.sendReply;
  const sendMultipart = deps.sendMultipart;
  const now = typeof deps.now === 'number' ? deps.now : Date.now();
  const fromObj = from ?? (hintLang ? { language_code: hintLang } : null);
  const rawHint = String(hintLang ?? from?.language_code ?? '').trim().toLowerCase().split(/[-_]/)[0];
  const detectedLang = langMeta ?? detectUserLanguage(text, { fallbackCode: arabic ? 'ar' : 'en', from: fromObj });
  const langCode = (!langMeta && detectedLang?.confidence <= 0.6 && rawHint && /^[a-z]{2}$/.test(rawHint))
    ? rawHint
    : (detectedLang?.code || (arabic ? 'ar' : 'en'));
  const isArabic = langCode === 'ar' || arabic;

  const reply = async (msgText) => {
    if (typeof sendReply !== 'function') return false;
    try {
      const delivered = Boolean(await sendReply(env, chatId, msgText, threadId, messageId));
      if (!delivered) {
        console.warn?.(JSON.stringify({
          event: 'telegram_life_reply_failed',
          command: cmdPlane?.command,
          chat_id: String(chatId),
          reason: 'telegram_reply_rejected',
        }));
      }
      return delivered;
    } catch (err) {
      console.warn?.(JSON.stringify({
        event: 'telegram_life_reply_failed',
        command: cmdPlane?.command,
        chat_id: String(chatId),
        reason: redactSensitiveText(err?.message ?? String(err), [], 120),
      }));
      return false;
    }
  };
  const withDeliveryStatus = (payload, delivered) => (delivered
    ? { ...payload, delivered: true }
    : { ...payload, ok: false, delivered: false, deliveryError: 'telegram_reply_rejected' });

  if (!cmdPlane?.handled) return { handled: false, delivered: false };

  if (isTelegramLifeCommand(cmdPlane) && !isLifeRateLimitExempt(cmdPlane)) {
    const rate = checkLifeCommandRateLimit({
      userId,
      chatId,
      now,
      maxRequests: deps.rateLimitMaxRequests ?? LIFE_RATE_LIMIT_MAX_REQUESTS,
      windowMs: deps.rateLimitWindowMs ?? LIFE_RATE_LIMIT_WINDOW_MS,
    });
    if (!rate.allowed) {
      const msg = formatRateLimitNotice(langCode, rate.retryAfterSec);
      const delivered = await reply(msg);
      return {
        handled: true,
        kind: 'rate_limit',
        command: cmdPlane.command,
        ok: false,
        rateLimited: true,
        retryAfterSec: rate.retryAfterSec,
        text: msg,
        delivered,
      };
    }
  }

  // 1. Keyless Public APIs (/fx, /weather, /define, /paper, /holiday, /nasa, /country)
  if (PUBLIC_API_COMMANDS.has(cmdPlane.command) && cmdPlane.pendingAsync && cmdPlane.parsed) {
    try {
      const result = await runPublicApiCommand(cmdPlane.parsed, { fetchImpl, now, env });
      const formatted = result?.ok
        ? formatPublicApiResult(result, { langCode, arabic: isArabic })
        : getLocalizedCopy(langCode, 'api_failed', {
          kind: result?.kind ?? cmdPlane.command,
          error: redactSensitiveText(result?.message ?? result?.error ?? 'unknown', [], 180),
        });
      const delivered = await reply(formatted);
      return withDeliveryStatus({ handled: true, kind: 'public_api', command: cmdPlane.command, result, text: formatted }, delivered);
    } catch (err) {
      const errText = getLocalizedCopy(langCode, 'api_failed', {
        kind: cmdPlane.command,
        error: redactSensitiveText(err?.message ?? String(err), [], 180),
      });
      const delivered = await reply(errText);
      return withDeliveryStatus({ handled: true, kind: 'public_api', command: cmdPlane.command, ok: false, text: errText }, delivered);
    }
  }

  // 2. Reminders (/remind create|delete, /reminders list)
  if (REMINDER_COMMANDS.has(cmdPlane.command) && cmdPlane.pendingAsync && cmdPlane.parsed) {
    const parsed = cmdPlane.parsed;
    const isGuest = !isOwner;
    const sql = resolveDoSql(doState);

    if (parsed.action === 'create') {
      // I12: Anchor relative/tomorrow reminder timing to Telegram message.date when valid & recent.
      let effectiveParsed = parsed;
      let effectiveNow = now;
      const rawMsgDate = Number(update?.message?.date);
      if (Number.isFinite(rawMsgDate) && rawMsgDate > 0) {
        const msgTs = Math.floor(rawMsgDate * 1000);
        if (msgTs <= now + 5 * 60_000 && now - msgTs <= 24 * 60 * 60_000) {
          const reparsed = parseTelegramReminderCommand(text, {
            now: msgTs,
            expectedBotUsername: env?.TELEGRAM_BOT_USERNAME,
            ...(parsed.timeZone ? { timeZone: parsed.timeZone } : {}),
          });
          if (reparsed?.action === 'create' && Number.isFinite(reparsed.dueAt)) {
            effectiveParsed = reparsed;
            effectiveNow = msgTs;
          }
        }
      }

      // I11 / J03-J05: Deterministic reminder ID per update_id for idempotent crash recovery.
      const inboxMeta = update?.__inbox ?? null;
      const stableUpdateId = inboxMeta?.update_id ?? update?.update_id ?? null;
      const deterministicId = stableUpdateId != null ? `rem-tg-${stableUpdateId}` : undefined;
      const canDeferAlarm = typeof doState?.reconcileAlarm === 'function';
      const createPayload = {
        ...(deterministicId ? { id: deterministicId } : {}),
        userId,
        chatId,
        threadId,
        text: effectiveParsed.text,
        dueAt: effectiveParsed.dueAt,
        isGuest,
        explicitCommand: true,
        now: effectiveNow,
        ...(canDeferAlarm ? { deferAlarm: true } : {}),
      };

      let res = null;
      try {
        if (typeof doState?.createReminder === 'function') {
          res = await Promise.resolve(doState.createReminder(createPayload));
        } else if (sql) {
          res = createReminder(sql, createPayload);
        } else {
          const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
          const delivered = await reply(msg);
          return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: false, text: msg, delivered };
        }
      } catch {
        const msg = isArabic
          ? 'تعذّر حفظ التذكير حالياً. يرجى المحاولة لاحقاً.'
          : 'Unable to save your reminder right now. Please try again later.';
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: false, error: 'reminder_create_failed', text: msg, delivered };
      }

      if (!res?.ok) {
        const msg = res?.reason === 'guest_explicit_command_required'
          ? getLocalizedCopy(langCode, 'reminder_guest_denied')
          : getLocalizedCopy(langCode, 'api_failed', { kind: 'remind', error: res?.reason || 'invalid' });
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'remind', action: 'create', ok: false, result: res, text: msg, delivered };
      }

      const r = res.reminder;
      const hasInboxPhase = Boolean(inboxMeta && typeof doState?.setTelegramInboxPhase === 'function');
      const receiptSql = sql;
      const existingReceipt = stableUpdateId != null
        ? (typeof doState?.getTelegramUpdateReceipt === 'function'
          ? await Promise.resolve(doState.getTelegramUpdateReceipt(stableUpdateId))
          : (receiptSql ? getTelegramUpdateReceipt(receiptSql, stableUpdateId) : null))
        : null;
      if (stableUpdateId != null && !existingReceipt) {
        const recMeta = { updateId: stableUpdateId, scope: `${userId}:${chatId}`, action: 'remind_create', outcome: res.deduplicated ? 'deduplicated' : 'created', targetId: r.id, replyState: 'pending', now: effectiveNow };
        if (typeof doState?.recordTelegramEffectReceipt === 'function') await Promise.resolve(doState.recordTelegramEffectReceipt(recMeta));
        else if (receiptSql) recordTelegramEffectReceipt(receiptSql, recMeta);
      }

      // A09: Reconcile DO alarm explicitly; never claim "saved" silently if setAlarm throws.
      let alarmScheduled = true;
      let alarmWarning = null;
      if (canDeferAlarm && r?.due_at != null) {
        try {
          await doState.reconcileAlarm(effectiveNow, r.due_at);
        } catch {
          alarmScheduled = false;
          alarmWarning = 'alarm_schedule_failed';
          try { doState.markReminderAlarmNeedsReconcile?.(); } catch { /* non-fatal: alarm reconciled on next wake */ }
        }
      } else if (res?.alarm_scheduled === false || res?.warning === 'alarm_schedule_failed') {
        alarmScheduled = false;
        alarmWarning = res?.warning || 'alarm_schedule_failed';
      }

      // FIX-07: Only skip resending when 'replied' or receipt reply_state='delivered';
      // never blindly resend when receipt reply_state='ambiguous'.
      if ((inboxMeta && inboxMeta.phase === 'replied') || existingReceipt?.reply_state === 'delivered') {
        return {
          handled: true,
          kind: 'reminder',
          command: 'remind',
          action: 'create',
          ok: alarmScheduled,
          delivered: true,
          recovered: true,
          reminder: r,
          ...(alarmWarning ? { alarm_scheduled: false, warning: alarmWarning } : {}),
        };
      }
      if (existingReceipt?.reply_state === 'ambiguous') {
        return {
          handled: true,
          kind: 'reminder',
          command: 'remind',
          action: 'create',
          ok: alarmScheduled,
          delivered: false,
          ambiguous: true,
          reminder: r,
          warning: 'confirmation_delivery_ambiguous',
        };
      }

      const dstNote = effectiveParsed.dstAmbiguous
        ? (isArabic ? '\nملاحظة: وقت ملتبس بسبب انتهاء التوقيت الصيفي — تم اختيار الموعد الأبكر.' : '\nNote: Ambiguous DST fall-back time — earlier occurrence selected.')
        : '';
      const baseMsg = alarmScheduled
        ? getLocalizedCopy(langCode, 'reminder_saved', {
          id: r.id,
          text: r.text,
          schedule: effectiveParsed.scheduleLabel || new Date(r.due_at).toISOString(),
          dueIso: new Date(r.due_at).toISOString(),
        })
        : (isArabic
          ? `تم تسجيل التذكير (${r.id}) لكن تعذرت جدولة المنبه (alarm_schedule_failed — إعادة المحاولة مجدولة). ستتم المزامنة في التفعيل القادم.`
          : `Reminder recorded (${r.id}), but alarm scheduling failed (alarm_schedule_failed — retry scheduled). It will be reconciled on the next wake.`);
      const msg = `${baseMsg}${dstNote}`;

      if (hasInboxPhase) {
        try { await doState.setTelegramInboxPhase(inboxMeta.update_id, 'replying', { reminder_id: r.id }, inboxMeta.lease_until ?? null); } catch { /* non-fatal: lease prevents duplicate delivery */ }
      }
      if (stableUpdateId != null) {
        const markMeta = { updateId: stableUpdateId, replyState: 'sending' };
        if (typeof doState?.markTelegramReceiptReply === 'function') await Promise.resolve(doState.markTelegramReceiptReply(markMeta));
        else if (receiptSql) markTelegramReceiptReply(receiptSql, markMeta);
      }
      const delivered = await reply(msg);
      if (stableUpdateId != null) {
        const markMeta = { updateId: stableUpdateId, replyState: delivered ? 'delivered' : 'failed' };
        if (typeof doState?.markTelegramReceiptReply === 'function') await Promise.resolve(doState.markTelegramReceiptReply(markMeta));
        else if (receiptSql) markTelegramReceiptReply(receiptSql, markMeta);
      }
      if (hasInboxPhase) {
        try {
          await doState.setTelegramInboxPhase(
            inboxMeta.update_id,
            delivered ? 'replied' : 'effect_done',
            { reminder_id: r.id },
            inboxMeta.lease_until ?? null,
          );
        } catch { /* non-fatal: phase recovery handled by inbox lease */ }
      }
      const payload = {
        handled: true,
        kind: 'reminder',
        command: 'remind',
        action: 'create',
        ok: alarmScheduled,
        reminder: r,
        text: msg,
        ...(alarmWarning ? { alarm_scheduled: false, warning: alarmWarning } : {}),
      };
      return withDeliveryStatus(payload, delivered);
    }

    if (parsed.action === 'list') {
      const pageSize = 20;
      const page = Math.max(1, Number(parsed.page) || 1);
      const offset = (page - 1) * pageSize;
      let rows = null;
      let totalCount = null;
      try {
        if (typeof doState?.listReminders === 'function') {
          rows = await Promise.resolve(doState.listReminders({ userId, chatId, limit: pageSize, offset, strict: true }));
          if (typeof doState?.countReminders === 'function') {
            const cnt = await Promise.resolve(doState.countReminders({ userId, chatId, strict: true }));
            if (typeof cnt === 'number' && Number.isFinite(cnt)) totalCount = cnt;
          }
        } else if (sql) {
          rows = listReminders(sql, { userId, chatId, limit: pageSize, offset });
          totalCount = countReminders(sql, { userId, chatId });
        } else {
          const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
          const delivered = await reply(msg);
          return { handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: false, text: msg, delivered };
        }
      } catch {
        const msg = isArabic
          ? 'تعذّر تحميل تذكيراتك حالياً. يرجى المحاولة لاحقاً.'
          : 'Unable to load your reminders right now. Please try again later.';
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: false, error: 'reminder_list_failed', text: msg, delivered };
      }

      if (rows && !Array.isArray(rows) && rows.ok === false) {
        const msg = isArabic
          ? 'تعذّر تحميل تذكيراتك حالياً. يرجى المحاولة لاحقاً.'
          : 'Unable to load your reminders right now. Please try again later.';
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: false, error: rows.error || 'reminder_list_failed', text: msg, delivered };
      }

      const list = Array.isArray(rows) ? rows : [];
      const total = totalCount != null ? Math.max(totalCount, offset + list.length) : list.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      let ambiguousRows = [];
      try {
        if (typeof doState?.listAmbiguousReminders === 'function') {
          const amb = await Promise.resolve(doState.listAmbiguousReminders({ userId, chatId, limit: 10 }));
          if (Array.isArray(amb)) ambiguousRows = amb;
        } else if (sql) {
          ambiguousRows = listAmbiguousReminders(sql, { userId, chatId, limit: 10 });
        }
      } catch {
        ambiguousRows = [];
      }
      const reviewSection = ambiguousRows.length
        ? '\n\n' + [
          isArabic ? 'بحاجة لمراجعتك (حالة إرسال غير محسومة):' : 'Needs your review (ambiguous delivery state):',
          ...ambiguousRows.map((r, i) => `${i + 1}. [${r.id}] ${r.text}`),
          isArabic ? 'أرسل /remind retry <id> لإعادة المحاولة أو /remind cancel <id> للإلغاء.' : 'Send /remind retry <id> to retry or /remind cancel <id> to cancel.',
        ].join('\n')
        : '';
      let msg;
      if (total === 0) {
        msg = `${getLocalizedCopy(langCode, 'reminder_empty')}${reviewSection}`;
      } else if (list.length === 0 && offset > 0) {
        msg = `${isArabic
          ? `الصفحة ${page} خارج النطاق (إجمالي ${total} تذكير، الصفحات 1–${totalPages}). استخدم /reminders page 1.`
          : `Page ${page} is out of range (${total} active reminders, pages 1–${totalPages}). Use /reminders page 1.`}${reviewSection}`;
      } else if (total > pageSize || page > 1) {
        const startIdx = offset + 1;
        const endIdx = offset + list.length;
        const nextHint = page < totalPages ? ` — /reminders page ${page + 1}` : '';
        const header = isArabic
          ? `تذكيراتك النشطة (${total}) — عرض ${startIdx}–${endIdx} من ${total}${nextHint}:`
          : `Your active reminders (${total}) — Showing ${startIdx}–${endIdx} of ${total}${nextHint}:`;
        msg = [
          header,
          ...list.map((r, i) => `${offset + i + 1}. [${r.id}] ${r.text} — ${new Date(Number(r.due_at)).toISOString()}`),
        ].join('\n') + reviewSection;
      } else {
        msg = [
          getLocalizedCopy(langCode, 'reminder_list_header', { count: list.length }),
          ...list.map((r, i) => `${i + 1}. [${r.id}] ${r.text} — ${new Date(Number(r.due_at)).toISOString()}`),
        ].join('\n') + reviewSection;
      }
      const delivered = await reply(msg);
      return withDeliveryStatus({ handled: true, kind: 'reminder', command: 'reminders', action: 'list', ok: true, total, page, totalPages, reminders: list, ambiguous: ambiguousRows, text: msg }, delivered);
    }

    if (parsed.action === 'resolve' || parsed.action === 'retry' || parsed.action === 'cancel') {
      const resolution = parsed.action === 'resolve' ? parsed.resolution : parsed.action;
      let res = null;
      try {
        if (typeof doState?.resolveAmbiguousReminder === 'function') {
          res = await Promise.resolve(doState.resolveAmbiguousReminder({ userId, chatId, id: parsed.id, resolution, now }));
        } else if (sql) {
          res = resolveAmbiguousReminder(sql, { userId, chatId, id: parsed.id, resolution, now });
        } else {
          const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
          const delivered = await reply(msg);
          return { handled: true, kind: 'reminder', command: cmdPlane.command, action: resolution, ok: false, text: msg, delivered };
        }
      } catch {
        const msg = isArabic ? `تعذّر تحديث التذكير ${parsed.id} حالياً.` : `Unable to update reminder ${parsed.id} right now.`;
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: cmdPlane.command, action: resolution, ok: false, error: 'reminder_resolve_failed', text: msg, delivered };
      }
      const msg = res?.ok
        ? (resolution === 'retry'
          ? (isArabic ? `تمت إعادة جدولة التذكير (${parsed.id}) للإرسال.` : `Reminder (${parsed.id}) rescheduled for delivery.`)
          : (isArabic ? `تم إلغاء التذكير (${parsed.id}).` : `Reminder (${parsed.id}) cancelled.`))
        : (isArabic ? `لا يوجد تذكير غير محسوم بالمعرّف ${parsed.id}.` : `No ambiguous reminder found with id ${parsed.id}.`);
      const delivered = await reply(msg);
      return withDeliveryStatus({ handled: true, kind: 'reminder', command: cmdPlane.command, action: resolution, ok: Boolean(res?.ok), result: res, text: msg }, delivered);
    }

    if (parsed.action === 'delete') {
      const inboxMeta = update?.__inbox ?? null;
      const stableUpdateId = inboxMeta?.update_id ?? update?.update_id ?? null;
      const priorReceipt = stableUpdateId != null
        ? (typeof doState?.getTelegramUpdateReceipt === 'function'
          ? await Promise.resolve(doState.getTelegramUpdateReceipt(stableUpdateId))
          : (sql ? getTelegramUpdateReceipt(sql, stableUpdateId) : null))
        : null;
      // NEW-03: if prior delete succeeded before reply delivered, confirm deletion without re-deleting.
      if (priorReceipt?.action === 'remind_delete' && priorReceipt?.outcome === 'deleted') {
        if (priorReceipt.reply_state === 'delivered') {
          return { handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: true, deleted: true, recovered: true, delivered: true };
        }
        const msg = getLocalizedCopy(langCode, 'reminder_deleted', { id: priorReceipt.target_id || parsed.id });
        const delivered = await reply(msg);
        const markMeta = { updateId: stableUpdateId, replyState: delivered ? 'delivered' : 'failed' };
        if (typeof doState?.markTelegramReceiptReply === 'function') await Promise.resolve(doState.markTelegramReceiptReply(markMeta));
        else if (sql) markTelegramReceiptReply(sql, markMeta);
        return withDeliveryStatus({ handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: true, deleted: true, recovered: true, text: msg }, delivered);
      }

      let res = null;
      try {
        if (typeof doState?.deleteReminder === 'function') {
          res = await Promise.resolve(doState.deleteReminder({ userId, chatId, id: parsed.id }));
        } else if (sql) {
          res = deleteReminder(sql, { userId, chatId, id: parsed.id });
        } else {
          const msg = getLocalizedCopy(langCode, 'reminder_storage_unavailable');
          const delivered = await reply(msg);
          return { handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: false, text: msg, delivered };
        }
      } catch {
        const msg = isArabic
          ? `تعذّر حذف التذكير ${parsed.id} حالياً. يرجى المحاولة لاحقاً.`
          : `Unable to delete reminder ${parsed.id} right now. Please try again later.`;
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: false, deleted: false, error: 'reminder_delete_failed', text: msg, delivered };
      }

      if (res?.ok === false) {
        const msg = isArabic
          ? `تعذّر حذف التذكير ${parsed.id} حالياً. يرجى المحاولة لاحقاً.`
          : `Unable to delete reminder ${parsed.id} right now. Please try again later.`;
        const delivered = await reply(msg);
        return { handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: false, deleted: false, error: res?.error || 'reminder_delete_failed', text: msg, delivered };
      }

      if (stableUpdateId != null) {
        const recMeta = {
          updateId: stableUpdateId,
          scope: `${userId}:${chatId}`,
          action: 'remind_delete',
          outcome: res?.deleted ? 'deleted' : (res?.reason === 'sending_in_progress' ? 'sending_in_progress' : 'not_found'),
          targetId: parsed.id,
          replyState: 'sending',
          now,
        };
        if (typeof doState?.recordTelegramEffectReceipt === 'function') await Promise.resolve(doState.recordTelegramEffectReceipt(recMeta));
        else if (sql) recordTelegramEffectReceipt(sql, recMeta);
      }

      const msg = res?.deleted
        ? getLocalizedCopy(langCode, 'reminder_deleted', { id: parsed.id })
        : res?.reason === 'sending_in_progress'
          ? (isArabic
            ? `التذكير ${parsed.id} قيد الإرسال حالياً ولا يمكن حذفه الآن.`
            : `Reminder ${parsed.id} is currently being sent and cannot be deleted right now.`)
          : getLocalizedCopy(langCode, 'reminder_not_found', { id: parsed.id });
      const delivered = await reply(msg);
      if (stableUpdateId != null) {
        const markMeta = { updateId: stableUpdateId, replyState: delivered ? 'delivered' : 'failed' };
        if (typeof doState?.markTelegramReceiptReply === 'function') await Promise.resolve(doState.markTelegramReceiptReply(markMeta));
        else if (sql) markTelegramReceiptReply(sql, markMeta);
      }
      return withDeliveryStatus({ handled: true, kind: 'reminder', command: cmdPlane.command, action: 'delete', ok: Boolean(res?.ok), deleted: Boolean(res?.deleted), text: msg }, delivered);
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
      try {
        sent = Boolean(await sendMultipart(env, 'sendDocument', fields, 'document', bytes, sticker.filename, sticker.mime || 'image/svg+xml'));
      } catch {
        sent = false;
      }
    }
    if (sent) {
      return { handled: true, kind: 'sticker', command: 'sticker', sticker, ok: true, delivered: true, text: caption };
    }
    const failMsg = getLocalizedCopy(langCode, 'sticker_failed', { filename: sticker.filename });
    const fallbackDelivered = await reply(failMsg);
    return { handled: true, kind: 'sticker', command: 'sticker', sticker, ok: false, delivered: false, fallbackDelivered, deliveryError: 'telegram_sticker_rejected', text: failMsg };
  }

  // Fallback for any other command
  const delivered = await reply(cmdPlane.text);
  return withDeliveryStatus({ handled: true, kind: 'text', command: cmdPlane.command, text: cmdPlane.text }, delivered);
}

export async function flushDueTelegramReminders({
  env = {},
  doState = null,
  sendReply = null,
  now = Date.now(),
  limit = 25,
  langCode = null,
  maxRetries = MAX_REMINDER_RETRIES,
  baseBackoffMs = REMINDER_RETRY_BASE_MS,
  staleMs = REMINDER_STUCK_SENDING_MS,
} = {}) {
  const sql = resolveDoSql(doState);
  if (!sql || typeof sendReply !== 'function') return { fired: 0, skipped: 'unavailable' };
  // Zero idle rowsWritten: never touch schema or write when no reminders table exists.
  if (!sqlHasRemindersTable(sql)) return { fired: 0, skipped: 'no_table' };
  const recovered = sweepStuckSendingReminders(sql, { now, staleMs });
  // Pull a wider window and fair-pick round-robin across chats so one heavy user never starves others (FIX-10).
  const candidateDue = listDuePendingReminders(sql, { now, limit: Math.min(200, Math.max(limit * 4, 50)) });
  const due = fairPickRemindersByChat(candidateDue, limit);
  if (!due.length) return { fired: 0, delivered: 0, ...(recovered.ambiguous ? { ambiguous: recovered.ambiguous } : {}) };
  let firedCount = 0;
  let sentCount = 0;
  let retriedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  for (const r of due) {
    // X01 + FND-05 + FND-21: atomically claim with lease_generation & due_at match.
    const claim = claimReminderWithLease(sql, { id: r.id, now, expectedDueAt: r.due_at });
    if (!claim.claimed) {
      skippedCount += 1;
      continue;
    }
    const resolvedLang = langCode || r.lang_code || detectUserLanguage(r.text, { fallbackCode: 'en' }).code;
    const prefix = getReminderPrefix(resolvedLang);
    let sendRes = { ok: false, retryAfterSec: null, permanent: false, error: null };
    const rowThreadId = r.thread_id != null && Number.isInteger(Number(r.thread_id)) && Number(r.thread_id) > 0
      ? Number(r.thread_id)
      : null;
    try {
      const rawRes = await sendReply(env, r.chat_id, `${prefix}: ${r.text}`, rowThreadId);
      if (rawRes && typeof rawRes === 'object') {
        const retrySec = Number(rawRes.retryAfterSec ?? rawRes.retry_after);
        sendRes = {
          ok: rawRes.ok === true,
          status: rawRes.status ?? null,
          retryAfterSec: Number.isFinite(retrySec) && retrySec > 0 ? Math.ceil(retrySec) : null,
          permanent: rawRes.permanent === true,
          error: rawRes.error ?? null,
        };
      } else {
        sendRes = { ok: Boolean(rawRes), status: null, retryAfterSec: null, permanent: false, error: null };
      }
    } catch (err) {
      sendRes = { ok: false, status: null, retryAfterSec: null, permanent: false, error: String(err?.message || err || 'send_error').slice(0, 120) };
    }
    // X02 + FND-05 + FIX-10: mark fired/failed fenced by leaseGeneration, honoring retry_after.
    if (sendRes.ok) {
      if (markReminderFired(sql, { id: r.id, now, leaseGeneration: claim.leaseGeneration })) {
        firedCount += 1;
        sentCount += 1;
      } else {
        skippedCount += 1;
      }
    } else {
      const failure = markReminderSendFailed(sql, {
        id: r.id,
        now,
        leaseGeneration: claim.leaseGeneration,
        maxRetries,
        baseBackoffMs,
        retryAfterSec: sendRes.retryAfterSec,
        permanent: sendRes.permanent,
      });
      if (failure.fenced) skippedCount += 1;
      else if (failure.status === 'failed') failedCount += 1;
      else retriedCount += 1;
    }
  }
  return {
    fired: firedCount,
    delivered: sentCount,
    ...(retriedCount ? { retried: retriedCount } : {}),
    ...(failedCount ? { failed: failedCount } : {}),
    ...(skippedCount ? { skipped: skippedCount } : {}),
    ...(recovered.ambiguous ? { ambiguous: recovered.ambiguous } : {}),
  };
}
