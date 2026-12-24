// Expand-2051 A monolith extraction: Telegram identity/welcome helpers
// moved verbatim out of src/ingress.mjs. ingress.mjs re-exports
// TELEGRAM_CHANNEL_INSTRUCTION; behaviour unchanged.
import { TELEGRAM_QUALITY_INSTRUCTION } from './telegram-format.mjs';
import { isArabicTelegramUser } from './telegram-media-prompt.mjs';
import { buildPersonalizationPromptContext } from './personalization.mjs';

export function buildTelegramPersonalizationHint(userContext = {}) {
  return buildPersonalizationPromptContext(userContext);
}

export function maskTelegramHandle(username) {
  if (typeof username !== 'string' || !username) return 'unknown';
  const clean = username.replace(/^@/, '').trim();
  if (!clean) return 'unknown';
  if (clean.length <= 4) return 'user****';
  return `user****${clean.slice(-2)}`;
}

export function telegramDisplayName(from = {}) {
  const name = [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim();
  if (name) return name.slice(0, 160);
  if (typeof from.username === 'string' && from.username.trim()) return `@${from.username.replace(/^@/, '').slice(0, 64)}`;
  return String(from.id ?? 'unknown').slice(0, 128);
}

export function telegramPromptName(from = {}) {
  return [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim() || 'the user';
}

export function sharedTelegramPhone(message, chatId, userId) {
  const contact = message.contact;
  if (typeof contact?.phone_number !== 'string' || !contact.phone_number.trim()) return null;
  const uid = String(userId ?? '').trim();
  if (!uid) return null;
  const sharedWithSender = contact.user_id != null && String(contact.user_id) === uid;
  const sharedInPrivateChat = contact.user_id == null && String(chatId) === uid;
  return sharedWithSender || sharedInPrivateChat ? contact.phone_number.trim().slice(0, 64) : null;
}

// Thin wrapper over the shared sender in reply-delivery.mjs
// (Track C union: ingress logic moved verbatim there). Exported
// signature and boolean return preserved for all callers/tests.

export function telegramWelcomeKeyboard() {
  return { inline_keyboard: [
    [{ text: 'العربية', callback_data: 'lang:ar' }, { text: 'English', callback_data: 'lang:en' }],
    [{ text: '✨ Recommendations', callback_data: 'rec:run' }],
  ] };
}



export function telegramContactSavedReply(from, displayName) {
  const arabic = isArabicTelegramUser(from, displayName);
  return arabic
    ? `شكراً يا ${displayName}! تم حفظ رقمك واسمك بدون أي تسجيل دخول — أرسل رسالتك أو ملفك أو صوتك الآن.`
    : `Thanks, ${displayName}! Your name and number are saved with no login needed — send a message, voice note, photo, or file anytime.`;
}

export const DEFAULT_RETENTION_DAYS = 30;

export function resolveTelegramPrivacyState(profile = null) {
  const memoryEnabled = Boolean(
    profile?.memory_opt_in === true
    || profile?.memory_opt_in === 1
    || profile?.memory_enabled === true
    || profile?.memory_enabled === 1
  );
  return {
    mode: memoryEnabled ? 'memory' : 'guest',
    ephemeral: !memoryEnabled,
    memoryEnabled,
    autoSaveAllowed: memoryEnabled,
    retentionDays: Number.isFinite(profile?.retention_days) && profile.retention_days > 0
      ? Math.trunc(profile.retention_days)
      : DEFAULT_RETENTION_DAYS,
  };
}

export function shouldAutoSaveIdentity(profile = null) {
  return resolveTelegramPrivacyState(profile).autoSaveAllowed;
}

export function buildTelegramPrivacyReply({
  action = 'status',
  arabic = false,
  profile = null,
  retentionDays = DEFAULT_RETENTION_DAYS,
  exportedData = null,
  deleted = false,
} = {}) {
  const state = resolveTelegramPrivacyState(profile);
  const days = state.retentionDays || retentionDays;
  if (action === 'enable') {
    return arabic
      ? `تم تفعيل الذاكرة الاختيارية (الاحتفاظ حتى ${days} يوماً). يمكنك إيقافها أو تصدير بياناتك أو حذفها في أي وقت عبر /memory off أو /mydata export أو /mydata delete.`
      : `Optional memory is now enabled (retained up to ${days} days). You can disable, export, or delete your data anytime via /memory off, /mydata export, or /mydata delete.`;
  }
  if (action === 'disable') {
    return arabic
      ? 'تم إيقاف حفظ الذاكرة والتفضيلات. عادت الجلسة إلى وضع الضيف المؤقت بدون حفظ تلقائي للاسم أو المعرّف.'
      : 'Memory and preference saving is now disabled. You are back in ephemeral guest mode with no automatic saving of your name or ID.';
  }
  if (action === 'export') {
    const summary = exportedData ? JSON.stringify(exportedData) : '{}';
    return arabic
      ? `تصدير بياناتك المحفوظة:\n${summary}`
      : `Export of your stored data:\n${summary}`;
  }
  if (action === 'delete') {
    return arabic
      ? (deleted ? 'تم حذف بياناتك الشخصية المحفوظة والذاكرة والتفضيلات بالكامل.' : 'لا توجد بيانات شخصية محفوظة لحذفها (وضع الضيف).')
      : (deleted ? 'All stored personal profile data, memory, and preferences have been deleted.' : 'No stored personal data found to delete (guest mode).');
  }
  if (arabic) {
    return [
      `الخصوصية: ${state.memoryEnabled ? 'ذاكرة اختيارية مفعّلة' : 'وضع الضيف المؤقت (افتراضي، بدون حفظ تلقائي للاسم أو المعرّف)'}.`,
      `الوجهات: Cloudflare Worker ومزود الذكاء الاصطناعي المختار للمحادثة والمهام؛ وعند استخدام أوامر الأدوات العامة (/weather، /fx، /nasa، /paper، /define، /holiday، /country) تُرسل الطلبات أيضاً إلى Open-Meteo أو open.er-api.com/Frankfurter أو NASA أو OpenAlex أو DictionaryAPI أو Nager.Date أو RestCountries عند الاستدعاء فقط. الاحتفاظ: حتى ${days} يوماً للبيانات المفعّلة.`,
      'التحكم: /memory on للتفعيل · /memory off للإيقاف · /mydata export للتصدير · /mydata delete للحذف الفوري.',
    ].join('\n');
  }
  return [
    `Privacy: ${state.memoryEnabled ? 'opt-in memory enabled' : 'ephemeral guest mode (default; name/ID are NOT auto-saved)'}.`,
    `Destinations: Cloudflare Worker and the selected AI provider for chat/tasks; optional public-API commands (/weather, /fx, /nasa, /paper, /define, /holiday, /country) also query Open-Meteo, open.er-api.com/Frankfurter, NASA, OpenAlex, DictionaryAPI, Nager.Date, or RestCountries only when invoked. Retention: up to ${days} days if opted in.`,
    'Controls: /memory on to enable · /memory off to disable · /mydata export to export · /mydata delete to delete immediately.',
  ].join('\n');
}

export function telegramWelcome(from, displayName, { hasRealName = true, ephemeral = true, memoryEnabled = false, retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  const optedIn = Boolean(memoryEnabled && !ephemeral);
  if (arabic) {
    const nameHint = hasRealName ? '' : ' لإضافة اسم مفضل اختياري (بعد تفعيل الذاكرة)، أرسل: "اسمي ...".';
    const privacy = optedIn
      ? `الذاكرة الاختيارية مفعّلة (الاحتفاظ حتى ${retentionDays} يوماً).`
      : `أنت الآن في وضع الضيف المؤقت — لا يتم حفظ اسمك أو معرّفك بشكل دائم إلا بموافقتك (/memory on).`;
    return `أهلاً ${displayName}! لا تحتاج إلى تسجيل دخول — ${privacy} تُعالج الطلبات عبر Cloudflare Worker ومزود الذكاء الاصطناعي المختار؛ وعند استدعاء أوامر الأدوات العامة (/weather، /fx، /nasa، /paper، /define، /holiday، /country) فقط يتم الاتصال بـ Open-Meteo أو open.er-api.com/Frankfurter أو NASA أو OpenAlex أو DictionaryAPI أو Nager.Date أو RestCountries. لإدارة الخصوصية: /memory off للإيقاف، /mydata export للتصدير، /mydata delete للحذف.${nameHint} أرسل نصاً أو صوتاً أو صورة أو ملفاً في أي وقت.`;
  }
  const nameHint = hasRealName ? '' : ' To set an optional preferred name (after opting in), reply with "my name is ...".';
  const privacy = optedIn
    ? `Opt-in memory is enabled (retained up to ${retentionDays} days).`
    : `You are in ephemeral guest mode — your name and Telegram ID are NOT saved persistently unless you explicitly opt in (/memory on).`;
  return `Welcome, ${displayName}! No login needed — ${privacy} Requests are processed by the Cloudflare Worker and the selected AI provider; optional public-API commands (/weather, /fx, /nasa, /paper, /define, /holiday, /country) contact Open-Meteo, open.er-api.com/Frankfurter, NASA, OpenAlex, DictionaryAPI, Nager.Date, or RestCountries only when invoked. Privacy controls: /memory off to disable, /mydata export to export, /mydata delete to delete.${nameHint} Send text, a voice note, photo, video, or file anytime.`;
}

export function telegramFirstUseNotice(from, displayName, { hasRealName = true, ephemeral = true, memoryEnabled = false, retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  const optedIn = Boolean(memoryEnabled && !ephemeral);
  if (arabic) {
    const namePrompt = hasRealName ? '' : ' ويمكنك تحديد اسمك المفضل بعد التفعيل عبر "اسمي ...".';
    return optedIn
      ? `مرحباً ${displayName}! بدون تسجيل دخول — الذاكرة الاختيارية مفعّلة (الاحتفاظ حتى ${retentionDays} يوماً). يمكنك الإيقاف/التصدير/الحذف عبر /memory off و/mydata export و/mydata delete.${namePrompt}`
      : `مرحباً ${displayName}! بدون تسجيل دخول — بدأت في وضع الضيف المؤقت بدون حفظ دائم لاسمك أو معرّفك. لحفظ التفضيلات بموافقتك أرسل /memory on، ولعرض السياسة أو التصدير أو الحذف استخدم /mydata export و/mydata delete.${namePrompt}`;
  }
  const namePrompt = hasRealName ? '' : ' After opting in, reply with "my name is ..." anytime to set a preferred name.';
  return optedIn
    ? `Hi ${displayName}! No login needed — opt-in memory is enabled (retained up to ${retentionDays} days). Manage anytime with /memory off, /mydata export, and /mydata delete.${namePrompt}`
    : `Hi ${displayName}! No login needed — you are starting in ephemeral guest mode with no persistent saving of your name or ID. Opt in with /memory on to save preferences, or use /mydata export and /mydata delete anytime.${namePrompt}`;
}

export const TELEGRAM_AGENT_GUARDRAIL = 'Never claim you can enable, disable, or toggle agents or /enable status, and never mention /muse, /instinct, /dot, or /quad enablement unless the user explicitly asks about them.';

export const TELEGRAM_TEXT_CHANNEL_INSTRUCTION = `Telegram channel context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. ${TELEGRAM_AGENT_GUARDRAIL} No media is attached to this message: do not ask for, offer to analyze, or reference photos, videos, or files. Keep replies fast, natural, concise, and tailored to the user’s language (Arabic/English) and interests. ${TELEGRAM_QUALITY_INSTRUCTION}`;

export const TELEGRAM_CHANNEL_INSTRUCTION = `Telegram channel context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. ${TELEGRAM_AGENT_GUARDRAIL} All media/file/sticker types are accepted up to 19.5MB (the cloud Telegram Bot API download ceiling is 20MB; larger files such as 100MB cannot be downloaded by a cloud bot at all). If attached media is unreadable (media_unreadable marker), a link is unreadable (link_unreadable marker), or a file exceeds 19.5MB (accepted up to 100MiB as a queued reference for the local daemon/named agent, not yet read), tell the user honestly in their language, or ask for a compressed copy/direct HTTPS link for immediate analysis; never invent media or link contents you could not read. Keep replies fast, natural, concise, and tailored to the user’s language (Arabic/English) and interests. ${TELEGRAM_QUALITY_INSTRUCTION}`;
